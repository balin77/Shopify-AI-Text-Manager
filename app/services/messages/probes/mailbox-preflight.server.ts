/**
 * Probe only: a credential-free look at an IMAP or SMTP endpoint, for what the
 * libraries do not report (TCP and TLS timings, cipher, certificate, what the
 * server advertises before login). It speaks just CAPABILITY / EHLO and
 * STARTTLS, and never sends a user name or password.
 */
import net from "node:net";
import tls from "node:tls";
import { classifyMailError, MailError } from "../mail-connection.server";
import { mailPortSecurity } from "../mail-host.server";
import { MAIL_EHLO_NAME, type MailEndpoint } from "../mail-connection.server";

export interface PreflightResult {
  tcpMs: number;
  tlsMs: number;
  tlsVersion: string | null;
  cipher: string | null;
  certificate: { issuer: string; validFrom: string; validTo: string };
  /** Advertised over TLS, before login. */
  capabilities: string[];
}

class LineChannel {
  private buffer = "";
  private waiter: { done: (l: string[]) => void; fail: (e: Error) => void; isLast: (l: string) => boolean } | null = null;
  private lines: string[] = [];
  /** Bytes of the answer being collected; a counter, never a re-join. */
  private held = 0;
  private failure: Error | null = null;
  private readonly onData = (chunk: Buffer) => {
    if (this.failure) return;
    // A server that talks without end must not grow this process.
    if (this.buffer.length + this.held + chunk.length > 64 * 1024) return this.fail(new MailError("protocolError"));
    this.buffer += chunk.toString("latin1");
    this.pump();
  };
  private readonly onError = (error: Error) => this.fail(error);
  private readonly onClose = () => this.fail(new MailError("connectRefused"));

  constructor(private socket: net.Socket) {
    this.attach();
  }

  private attach() {
    this.socket.on("data", this.onData);
    this.socket.on("error", this.onError);
    this.socket.on("close", this.onClose);
  }

  detach() {
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("close", this.onClose);
  }

  get pending(): boolean {
    return this.buffer.length > 0;
  }

  private fail(error: Error) {
    this.failure = error;
    this.waiter?.fail(error);
    this.waiter = null;
  }

  private pump() {
    let at: number;
    while (this.waiter && (at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at).replace(/\r$/, "");
      this.buffer = this.buffer.slice(at + 1);
      this.lines.push(line);
      this.held += line.length + 2;
      if (this.waiter.isLast(line)) {
        const { done } = this.waiter;
        const lines = this.lines;
        this.waiter = null;
        this.lines = [];
        this.held = 0;
        done(lines);
      }
    }
  }

  read(isLast: (line: string) => boolean): Promise<string[]> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((done, fail) => {
      this.waiter = { done, fail, isLast };
      this.pump();
    });
  }

  send(line: string) {
    this.socket.write(`${line}\r\n`);
  }
}

const SMTP_LAST = (line: string) => /^\d{3}(?: |$)/.test(line);

async function smtpCommand(channel: LineChannel, command: string | null): Promise<string[]> {
  if (command) channel.send(command);
  return channel.read(SMTP_LAST);
}

/** EHLO extensions, without the first line (it names the server and OUR ip). */
async function smtpEhlo(channel: LineChannel): Promise<string[]> {
  const lines = await smtpCommand(channel, `EHLO ${MAIL_EHLO_NAME}`);
  if (!lines[lines.length - 1].startsWith("250")) throw new MailError("protocolError");
  return lines.slice(1).map((l) => l.slice(4).trim()).filter(Boolean);
}

async function imapCapability(channel: LineChannel, tag: string): Promise<string[]> {
  channel.send(`${tag} CAPABILITY`);
  const lines = await channel.read((l) => l.startsWith(`${tag} `));
  const capability = lines.find((l) => l.startsWith("* CAPABILITY "));
  return capability ? capability.slice("* CAPABILITY ".length).split(" ").filter(Boolean) : [];
}

export async function preflightMailEndpoint(
  endpoint: MailEndpoint,
  options: { register?: (close: () => void) => void; timeoutMs?: number } = {},
): Promise<PreflightResult> {
  const security = mailPortSecurity(endpoint.protocol, endpoint.port);
  if (!security) throw new MailError("portNotAllowed");
  const sockets: net.Socket[] = [];
  const close = () => sockets.forEach((s) => s.destroy());
  options.register?.(close);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = async (): Promise<PreflightResult> => {
    const started = Date.now();
    const plain = net.connect({ host: endpoint.address, port: endpoint.port });
    sockets.push(plain);
    await new Promise<void>((resolve, reject) => {
      plain.once("connect", resolve);
      plain.once("error", reject);
    });
    const tcpMs = Date.now() - started;

    const upgrade = async (): Promise<{ socket: tls.TLSSocket; tlsMs: number }> => {
      const from = Date.now();
      const socket = tls.connect({
        socket: plain,
        servername: endpoint.host,
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
      });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", resolve);
        socket.once("error", reject);
      });
      return { socket, tlsMs: Date.now() - from };
    };

    let socket: tls.TLSSocket;
    let tlsMs: number;
    let channel: LineChannel;
    let capabilities: string[];

    if (security === "implicit") {
      ({ socket, tlsMs } = await upgrade());
      channel = new LineChannel(socket);
      if (endpoint.protocol === "imap") {
        await channel.read((l) => l.startsWith("* "));
        capabilities = await imapCapability(channel, "a1");
      } else {
        await smtpCommand(channel, null);
        capabilities = await smtpEhlo(channel);
      }
    } else {
      const clear = new LineChannel(plain);
      if (endpoint.protocol === "imap") {
        await clear.read((l) => l.startsWith("* "));
        const before = await imapCapability(clear, "a1");
        if (!before.some((c) => c.toUpperCase() === "STARTTLS")) throw new MailError("starttlsMissing");
        clear.send("a2 STARTTLS");
        const answer = await clear.read((l) => l.startsWith("a2 "));
        if (!/^a2 OK/i.test(answer[answer.length - 1])) throw new MailError("starttlsMissing");
      } else {
        await smtpCommand(clear, null);
        const before = await smtpEhlo(clear);
        if (!before.some((c) => c.toUpperCase() === "STARTTLS")) throw new MailError("starttlsMissing");
        const answer = await smtpCommand(clear, "STARTTLS");
        if (!answer[answer.length - 1].startsWith("220")) throw new MailError("starttlsMissing");
      }
      // Bytes already behind the OK were not sent over TLS.
      if (clear.pending) throw new MailError("protocolError");
      clear.detach();
      ({ socket, tlsMs } = await upgrade());
      channel = new LineChannel(socket);
      capabilities = endpoint.protocol === "imap" ? await imapCapability(channel, "a3") : await smtpEhlo(channel);
    }

    const peer = socket.getPeerCertificate();
    const issuer = [peer.issuer?.O, peer.issuer?.CN].flat().filter(Boolean).join(" / ");
    const result: PreflightResult = {
      tcpMs,
      tlsMs,
      tlsVersion: socket.getProtocol(),
      cipher: socket.getCipher()?.name ?? null,
      certificate: { issuer, validFrom: peer.valid_from, validTo: peer.valid_to },
      capabilities,
    };
    channel.send(endpoint.protocol === "imap" ? "a9 LOGOUT" : "QUIT");
    return result;
  };

  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new MailError("connectTimeout")), options.timeoutMs ?? 12_000);
      }),
    ]);
  } catch (error) {
    throw classifyMailError(error);
  } finally {
    clearTimeout(timer);
    // Let the goodbye leave before the socket goes.
    setTimeout(close, 50).unref?.();
  }
}
