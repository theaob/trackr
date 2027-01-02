import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionUser } from "@/lib/auth/publicUser";
import { requireProjectPermission } from "@/lib/auth/guards";
import { MAX_ATTACHMENT_SIZE } from "@/lib/attachments";
import { ImageError, attachImage, decodeImage, downloadImage } from "@/lib/imageUpload";
import { UPLOAD_LINK_MINUTES, createUploadLink } from "@/lib/uploadLinks";
import { ToolError, findIssue } from "./lookup";
import { CHANGES, guarded, issueKey, reply } from "./shared";

/** Attaching images. They can come three ways, because clients differ in what they can send. */
export function registerImageWrites(server: McpServer, user: SessionUser, { origin, tokenId }: { origin: string; tokenId: string }) {
  server.registerTool(
    "attach_image",
    {
      title: "Attach an image to an issue",
      description: [
        "Attach a PNG, JPEG, GIF or WebP image (up to 25 MB) to an issue. Say where it comes from in one of three ways:",
        "- A file you can reach with a shell: give neither url nor data. Nothing is attached yet; you get uploadUrl and a curl command that sends the file. This is the best way for any file on disk.",
        "- On the public web: give url, and Tamam downloads it.",
        "- Only for very small images, or when nothing else works: give data, the file as base64.",
        "The reply has markdown, which shows the image in a description or comment when put there.",
      ].join("\n"),
      inputSchema: {
        issue: issueKey,
        url: z.string().min(1).max(4000).optional().describe("The image's own address, https:// or http://"),
        data: z
          .string()
          .min(1)
          .max(Math.ceil(MAX_ATTACHMENT_SIZE * 1.4))
          .optional()
          .describe("The image file as base64"),
        file_name: z.string().trim().min(1).max(200).optional().describe('What to call it, such as "login-error.png"'),
      },
      annotations: { ...CHANGES, idempotentHint: false, openWorldHint: true },
    },
    guarded(async (args: { issue: string; url?: string; data?: string; file_name?: string }) => {
      if (args.url && args.data) throw new ToolError("Give url or data, not both.");
      const issue = await findIssue(user, args.issue);
      // Before downloading anything, or handing out a link that couldn't work.
      await requireProjectPermission(issue.projectId, "ADD_COMMENT");

      if (!args.url && !args.data) {
        const uploadUrl = origin + createUploadLink({ issueId: issue.id, issueKey: issue.key, fileName: args.file_name, tokenId });
        return reply({
          attached: false,
          issue: issue.key,
          uploadUrl,
          next: `Send the file, for example: curl --fail-with-body -T "path/to/image.png" "${uploadUrl}"`,
          note: `The link takes one image and works for ${UPLOAD_LINK_MINUTES} minutes.`,
        });
      }

      try {
        const { bytes, name } = args.url ? await downloadImage(args.url) : { bytes: decodeImage(args.data!), name: undefined };
        return reply({ attached: true, issue: issue.key, attachment: await attachImage(issue.id, bytes, args.file_name ?? name) });
      } catch (error) {
        if (error instanceof ImageError) throw new ToolError(error.message);
        throw error;
      }
    })
  );
}
