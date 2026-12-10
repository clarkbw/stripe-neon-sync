// JSON lines on stdout. Neon records stderr as ERROR, so nothing goes there.
type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

const ORDER: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function emit(level: Level, msg: string, fields: Fields = {}): void {
  const threshold = ORDER[process.env.LOG_LEVEL || "info"] ?? ORDER.info!;
  if (ORDER[level]! < threshold) return;
  process.stdout.write(`${JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields })}\n`);
}

export const log = {
  debug: (msg: string, fields?: Fields) => emit("debug", msg, fields),
  info: (msg: string, fields?: Fields) => emit("info", msg, fields),
  warn: (msg: string, fields?: Fields) => emit("warn", msg, fields),
  error: (msg: string, fields?: Fields) => emit("error", msg, fields),
};
