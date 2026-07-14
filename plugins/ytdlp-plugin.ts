import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

// The client fetches `api/youtube-audio?url=<youtube url>`; this middleware
// spawns yt-dlp in the background and streams the extracted audio back.
const API_PATH = "/api/youtube-audio";

const allowedHosts = new Set([
    "www.youtube.com",
    "youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
]);

const extractYoutubeUrl = (raw: string | null): string | null => {
    if (raw === null) {
        return null;
    }
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        return null;
    }
    if (!allowedHosts.has(url.hostname)) {
        return null;
    }
    return url.href;
};

const detectContentType = (chunk: Buffer): string => {
    if (chunk.length >= 8 && chunk.toString("latin1", 4, 8) === "ftyp") {
        return "audio/mp4";
    }
    if (chunk.length >= 4 && chunk.readUInt32BE(0) === 0x1a45dfa3) {
        return "audio/webm";
    }
    if (chunk.toString("latin1", 0, 4) === "OggS") {
        return "audio/ogg";
    }
    if (chunk.toString("latin1", 0, 4) === "fLaC") {
        return "audio/flac";
    }
    if (chunk.toString("latin1", 0, 4) === "RIFF") {
        return "audio/wav";
    }
    return "audio/mpeg";
};

const sendJsonError = (res: ServerResponse, status: number, message: string): void => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: message }));
};

const handle = (req: IncomingMessage, res: ServerResponse): void => {
    // connect strips the mount path, so req.url is like "/?url=..."
    const target = extractYoutubeUrl(new URL(req.url!, "http://localhost").searchParams.get("url"));
    if (target === null) {
        sendJsonError(res, 400, "invalid url: only YouTube urls are accepted");
        return;
    }

    const ytdlp = spawn(
        "yt-dlp",
        ["--no-playlist", "-f", "bestaudio[ext=m4a]/bestaudio", "-o", "-", "--", target],
        { stdio: ["ignore", "pipe", "pipe"] },
    );

    let headerSent = false;
    let stderrTail = "";

    ytdlp.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-2048);
    });

    ytdlp.stdout.on("data", (chunk: Buffer) => {
        if (!headerSent) {
            headerSent = true;
            res.statusCode = 200;
            res.setHeader("Content-Type", detectContentType(chunk));
            res.setHeader("Cache-Control", "no-store");
        }
        res.write(chunk);
    });

    ytdlp.on("error", (err: NodeJS.ErrnoException) => {
        if (headerSent) {
            res.destroy();
            return;
        }
        headerSent = true;
        const message = err.code === "ENOENT"
            ? "yt-dlp not found: install yt-dlp and make sure it is in PATH"
            : err.message;
        sendJsonError(res, 500, message);
    });

    ytdlp.on("close", (code) => {
        if (headerSent) {
            // abort the response if yt-dlp failed halfway through
            if (code === 0) {
                res.end();
            } else {
                res.destroy();
            }
            return;
        }
        headerSent = true;
        const lastLine = stderrTail.trim().split("\n").pop() ?? "";
        sendJsonError(res, 500, `yt-dlp exited with code ${code}: ${lastLine}`);
    });

    res.on("close", () => {
        ytdlp.kill("SIGKILL");
    });
};

export default function(): Plugin {
    return {
        name: "ytdlp-plugin",
        configureServer(server) {
            server.middlewares.use(API_PATH, handle);
        },
        configurePreviewServer(server) {
            server.middlewares.use(API_PATH, handle);
        },
    };
}
