/**
 * One entry point for opening any flight log by path: hangar_hal / preview JSONL, or an ArduPilot DataFlash
 * `.BIN` (SD card or SITL `.sitl/logs/`). The caller passes its file readers, so this stays IPC-agnostic.
 */
import { parseLog, type FlightLog } from "./flightLog";
import { isBinLogName, parseBinLog } from "./binToFlightLog";
import { fromBase64 } from "./dataflash";

export interface LogReaders {
  readText: (path: string) => Promise<string>;
  /** Raw bytes (preferred for .BIN). */
  readBytes?: (path: string) => Promise<Uint8Array | ArrayBuffer>;
  /** Same, base64-encoded (fallback for IPC that only moves strings). */
  readBytesB64?: (path: string) => Promise<string>;
}

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Is this a file the flight log viewer opens? */
export const isFlightLogPath = (p: string) => /\/logs\/[^/]+\.jsonl$/.test(p) || isBinLogName(p);

export async function loadFlightLog(path: string, io: LogReaders): Promise<FlightLog> {
  const name = base(path);
  if (!isBinLogName(name)) return parseLog(name, await io.readText(path));
  if (io.readBytes) return parseBinLog(name, await io.readBytes(path));
  if (io.readBytesB64) return parseBinLog(name, fromBase64(await io.readBytesB64(path)));
  throw new Error("reading .BIN logs needs a binary file reader (read_bytes)");
}
