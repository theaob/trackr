import net from "net";

export interface ReceivedMail {
  from: string;
  to: string;
  /** The message with its long lines and encoded characters put back together. */
  body: string;
  raw: string;
}

export interface FakeMailServer {
  port: number;
  received: ReceivedMail[];
  /** What it was sent after AUTH PLAIN, decoded. */
  logins: string[];
  /** Answers to give instead of accepting, by command. */
  refuse: Partial<Record<"AUTH" | "MAIL" | "RCPT" | "DATA", string>>;
  close(): Promise<void>;
}

const decode = (raw: string) =>
  Buffer.from(
    raw.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    "latin1"
  ).toString("utf8");

/** Just enough of a mail server to receive what Tamam sends, unencrypted. */
export async function startFakeMailServer(port = 0): Promise<FakeMailServer> {
  const received: ReceivedMail[] = [];
  const logins: string[] = [];
  const refuse: FakeMailServer["refuse"] = {};
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("latin1");
    let buffer = "";
    let inData = false;
    let mail = { from: "", to: "" };
    const say = (line: string) => socket.write(`${line}\r\n`);
    say("220 fake.test ESMTP");

    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          const raw = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          received.push({ ...mail, raw, body: decode(raw) });
          say("250 Accepted");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const command = line.slice(0, 4).toUpperCase();
        const refusal = refuse[command as keyof typeof refuse];
        if (refusal) say(refusal);
        else if (command === "EHLO") socket.write("250-fake.test\r\n250 AUTH PLAIN\r\n");
        else if (command === "AUTH") {
          logins.push(Buffer.from(line.split(" ")[2] ?? "", "base64").toString().split("\0").slice(1).join(":"));
          say("235 Welcome");
        } else if (command === "MAIL") {
          mail = { from: line.match(/<(.*?)>/)?.[1] ?? "", to: "" };
          say("250 OK");
        } else if (command === "RCPT") {
          mail.to = line.match(/<(.*?)>/)?.[1] ?? "";
          say("250 OK");
        } else if (command === "DATA") {
          inData = true;
          say("354 Go on");
        } else if (command === "QUIT") {
          say("221 Bye");
          socket.end();
        } else say("250 OK");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    logins,
    refuse,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
