import fs from "node:fs";
import { pipeline, Transform } from "node:stream";
import * as zlib from "node:zlib";
import { Decompress } from "fzstd";

export function isRolloutFile(file: string): boolean {
  return file.endsWith(".jsonl") || file.endsWith(".jsonl.zst");
}

function createDecoder() {
  // Node 20 lacks a native Zstandard decoder.
  if (typeof zlib.createZstdDecompress === "function") return zlib.createZstdDecompress();
  const decoder = new Decompress((chunk) => stream.push(Buffer.from(chunk)));
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      try {
        decoder.push(chunk);
        done();
      } catch (error) {
        done(error as Error);
      }
    },
    flush(done) {
      try {
        decoder.push(new Uint8Array(), true);
        done();
      } catch (error) {
        done(error as Error);
      }
    },
  });
  return stream;
}

export function openTranscript(file: string) {
  const input = fs.createReadStream(file);
  if (!file.endsWith(".jsonl.zst")) return input;
  const decoder = createDecoder();
  // pipeline closes the file when a caller stops after the header.
  pipeline(input, decoder, () => {});
  return decoder;
}

export interface CodexParentMetadata {
  parent_thread_id?: string;
  source?: { subagent?: { thread_spawn?: { parent_thread_id?: string } } };
}

export function codexParentId(meta?: CodexParentMetadata): string | undefined {
  const id = meta?.parent_thread_id ?? meta?.source?.subagent?.thread_spawn?.parent_thread_id;
  return typeof id === "string" && id ? id : undefined;
}
