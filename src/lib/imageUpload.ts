import http from "http";
import https from "https";
import net from "net";
import { uploadAttachment } from "@/lib/actions/attachments";
import { MAX_ATTACHMENT_SIZE, formatFileSize, imageFileName, imageTypeOf } from "@/lib/attachments";
import { guardedLookup, systemResolver, type Resolver } from "@/lib/webhookDelivery";
import { isBlockedAddress } from "@/lib/webhookUrl";

/**
 * Images that arrive as bytes, from Claude or an upload link, instead of from
 * a form in the browser. They become ordinary attachments.
 */

/** A problem with the image itself, in words for whoever sent it. */
export class ImageError extends Error {}

const TOO_LARGE = `The image is too large. The most an attachment can be is ${formatFileSize(MAX_ATTACHMENT_SIZE)}.`;

/** Attach an image to an issue, as whoever is acting. */
export async function attachImage(issueId: string, bytes: Uint8Array<ArrayBuffer>, name?: string) {
  if (bytes.length > MAX_ATTACHMENT_SIZE) throw new ImageError(TOO_LARGE);
  const type = imageTypeOf(bytes);
  if (!type) throw new ImageError("That isn't a PNG, JPEG, GIF or WebP image.");

  const form = new FormData();
  form.append("file", new File([bytes], imageFileName(name, type), { type }));
  const res = await uploadAttachment(issueId, form);
  if (!("attachment" in res) || !res.attachment) throw new ImageError(res.error || "The image couldn't be attached.");
  const { id, fileName, size } = res.attachment;
  return { id, fileName, type, size, markdown: `![${fileName.replace(/[[\]\\]/g, "\\$&")}](/api/v1/attachments/${id})` };
}

/** Read a stream to the end, giving up once it's larger than an attachment can be. */
export async function readLimited(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.length;
    if (size > MAX_ATTACHMENT_SIZE) throw new ImageError(TOO_LARGE);
    parts.push(chunk);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** Images sent as text: plain base64, or a whole data: address. */
export function decodeImage(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/^data:[^,]*;base64,/i, "").replace(/\s+/g, "");
  if (!base64 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(base64)) throw new ImageError("The image isn't valid base64.");
  return new Uint8Array(Buffer.from(base64, "base64"));
}

const MAX_REDIRECTS = 4;

interface FetchOptions {
  timeoutMs?: number;
  allowPrivate?: boolean;
  resolve?: Resolver;
}

/**
 * Download an image from the public web. The address comes from whoever is
 * asking, so internal ones are refused, at every redirect and at the moment of
 * connecting (see guardedLookup).
 */
export async function downloadImage(address: string, options: FetchOptions = {}): Promise<{ bytes: Uint8Array<ArrayBuffer>; name?: string }> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  let url = address;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: http.IncomingMessage;
    try {
      res = await get(url, deadline, options);
    } catch (error) {
      if (error instanceof ImageError) throw error;
      throw new ImageError(deadline.aborted ? "Downloading the image took too long." : "The image's address couldn't be reached.");
    }
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.destroy();
      url = new URL(res.headers.location, url).toString();
      continue;
    }
    if (status !== 200) {
      res.destroy();
      throw new ImageError(`The image's address answered with status ${status}.`);
    }
    try {
      const bytes = await readLimited(res);
      const last = new URL(url).pathname.split("/").pop();
      return { bytes, name: last ? safeDecode(last) : undefined };
    } catch (error) {
      if (error instanceof ImageError) throw error;
      throw new ImageError(deadline.aborted ? "Downloading the image took too long." : "The download broke off.");
    } finally {
      res.destroy();
    }
  }
  throw new ImageError("The image's address redirects too many times.");
}

function get(address: string, signal: AbortSignal, { allowPrivate = false, resolve = systemResolver }: FetchOptions) {
  return new Promise<http.IncomingMessage>((done, fail) => {
    const internal = new ImageError("That address is on a private network, so Tamam won't fetch it.");
    const url = URL.canParse(address) ? new URL(address) : null;
    if (!url || !/^https?:$/.test(url.protocol)) return fail(new ImageError("The image's address has to start with https:// or http://."));
    // Sockets skip the lookup for an address that's already a number.
    const literal = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(literal) && !allowPrivate && isBlockedAddress(literal)) return fail(internal);

    const client = url.protocol === "https:" ? https : http;
    client
      .get(url, {
        signal,
        headers: { Accept: "image/png,image/jpeg,image/gif,image/webp", "User-Agent": "Tamam" },
        lookup: guardedLookup(async (host) => {
          const entries = await resolve(host);
          if (!allowPrivate && entries.some((e) => isBlockedAddress(e.address))) throw internal;
          return entries;
        }, allowPrivate),
      })
      .on("response", done)
      .on("error", fail);
  });
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
