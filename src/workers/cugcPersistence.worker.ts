import { decodeCugc, encodeCugc, verifyCugcCandidate } from "../project/cugc";
import {
  ownedPayload,
  wirePayload,
  type CugcWorkerReply,
  type CugcWorkerRequest,
} from "../project/cugcWorker";

// ZIP and JSON canonicalization stay off the UI thread.
self.onmessage = async (event: MessageEvent<CugcWorkerRequest>) => {
  const { id, job } = event.data;
  try {
    let reply: CugcWorkerReply;
    let transfer: Transferable[];
    if (job.type === "verify") {
      reply = { id, type: "verified", result: await verifyCugcCandidate(job.bytes, job.options) };
      transfer = [];
    } else if (job.type === "decode") {
      const decoded = await decodeCugc(job.bytes, job.options);
      const payload = wirePayload(decoded.payload);
      reply = { id, type: "decoded", result: { ...decoded, payload } };
      transfer = [
        payload.nativeBaseline.bytes.buffer,
        ...payload.actorChunks.map((chunk) => chunk.bytes.buffer),
        ...(payload.optionalEntries ?? []).map((entry) => entry.bytes.buffer),
      ] as ArrayBuffer[];
    } else {
      const result = await encodeCugc(ownedPayload(job.payload), job.options);
      reply = { id, type: "encoded", result };
      transfer = [result.buffer];
    }
    self.postMessage(reply, transfer);
  } catch (error) {
    const detail = error as { code?: string; entryPath?: string };
    self.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : String(error),
      code: detail?.code,
      entryPath: detail?.entryPath,
    } satisfies CugcWorkerReply);
  }
};
