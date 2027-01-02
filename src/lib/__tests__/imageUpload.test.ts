import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/actions/attachments", () => ({ uploadAttachment: vi.fn() }));

import { imageFileName, imageTypeOf } from "@/lib/attachments";
import { decodeImage, downloadImage } from "@/lib/imageUpload";

const PNG = Buffer.from("89504e470d0a1a0a00", "hex");

describe("telling images apart", () => {
  it("goes by their first bytes", () => {
    expect(imageTypeOf(PNG)).toBe("image/png");
    expect(imageTypeOf(Buffer.from("ffd8ffe0", "hex"))).toBe("image/jpeg");
    expect(imageTypeOf(Buffer.from("GIF89a...."))).toBe("image/gif");
    expect(imageTypeOf(Buffer.from("RIFF1234WEBPVP8 "))).toBe("image/webp");
    for (const other of ["", "<svg/>", "RIFF1234WAVE", "%PDF-1.7"]) expect(imageTypeOf(Buffer.from(other)), other).toBeNull();
  });

  it("names a file by its real type", () => {
    expect(imageFileName("chart", "image/png")).toBe("chart.png");
    expect(imageFileName("photo.JPEG", "image/jpeg")).toBe("photo.JPEG");
    expect(imageFileName("page.html", "image/gif")).toBe("page.html.gif");
    expect(imageFileName(undefined, "image/webp")).toBe("image.webp");
  });

  it("reads base64 with or without a data: address", () => {
    const text = PNG.toString("base64");
    expect(Buffer.from(decodeImage(`data:image/png;base64,${text}`))).toEqual(PNG);
    expect(Buffer.from(decodeImage(`${text.slice(0, 4)}\n${text.slice(4)}`))).toEqual(PNG);
    expect(() => decodeImage("<b>")).toThrow("valid base64");
  });
});

describe("downloading an image", () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/moved") return res.writeHead(302, { Location: "/my%20shot.png" }).end();
      if (req.url === "/loop") return res.writeHead(302, { Location: "/loop" }).end();
      if (req.url === "/my%20shot.png") return res.writeHead(200).end(PNG);
      if (req.url === "/huge") {
        res.writeHead(200);
        const chunk = Buffer.alloc(1024 * 1024);
        const write = () => {
          while (!res.destroyed && res.write(chunk));
          if (!res.destroyed) res.once("drain", write);
        };
        return write();
      }
      if (req.url === "/slow") return;
      res.writeHead(404).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  const get = (path: string, timeoutMs = 5000) => downloadImage(base + path, { allowPrivate: true, timeoutMs });

  it("follows redirects and takes the name from the address", async () => {
    const { bytes, name } = await get("/moved");
    expect(Buffer.from(bytes)).toEqual(PNG);
    expect(name).toBe("my shot.png");
  });

  it("gives up on what it can't use", async () => {
    await expect(get("/nothing")).rejects.toThrow("status 404");
    await expect(get("/loop")).rejects.toThrow("redirects too many times");
    await expect(get("/huge")).rejects.toThrow("too large");
    await expect(get("/slow", 200)).rejects.toThrow("too long");
  });

  it("stays out of the private network, by name as well as by number", async () => {
    await expect(downloadImage(`${base}/my%20shot.png`)).rejects.toThrow("private network");
    const resolve = async () => [{ address: "127.0.0.1", family: 4 }];
    await expect(downloadImage(base.replace("127.0.0.1", "images.example"), { resolve })).rejects.toThrow("private network");
  });
});
