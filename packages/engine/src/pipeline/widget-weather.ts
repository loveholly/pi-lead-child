// Keep the existing storage format. Only coordinates enter the fixed request.
// A malformed weather identifier must never fall through to the shell.
export const WEATHER_PREFIX = "plc:weather:";

function coordinates(source: string): [number, number] {
  const match = /^(-?\d{1,3}(?:\.\d{1,6})?),(-?\d{1,3}(?:\.\d{1,6})?)$/.exec(source.slice(WEATHER_PREFIX.length));
  if (!match || Math.abs(Number(match[1])) > 90 || Math.abs(Number(match[2])) > 180) {
    throw new Error("天气坐标应为 plc:weather:纬度,经度（十进制度，最多 6 位小数）");
  }
  // City weather needs only a coarse location.
  return [Number(Number(match[1]).toFixed(2)), Number(Number(match[2]).toFixed(2))];
}

async function readWeather(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Open-Meteo HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > 16 * 1024) {
      await reader.cancel();
      throw new Error("Open-Meteo 响应过大");
    }
    chunks.push(Buffer.from(value));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Open-Meteo 响应格式不正确"); }
}

export async function weatherOutput(source: string, timeoutSeconds: number): Promise<string> {
  const [latitude, longitude] = coordinates(source);
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  url.searchParams.set("current", "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation_probability");
  const data = await readWeather(await fetch(url, {
    redirect: "error", credentials: "omit", signal: AbortSignal.timeout(Math.min(timeoutSeconds, 12) * 1000),
  }));
  const current = (data as { current?: Record<string, unknown> } | null)?.current;
  function measure(key: string, unit: "°C" | "%"): string {
    const n = current?.[key];
    if (typeof n !== "number" || !Number.isFinite(n) || (unit === "%" ? n < 0 || n > 100 : Math.abs(n) > 150)) {
      throw new Error(`Open-Meteo 缺少有效的 ${key}`);
    }
    return String(n) + unit;
  }
  return JSON.stringify({
    temperature: measure("temperature_2m", "°C"),
    apparent: measure("apparent_temperature", "°C"),
    humidity: measure("relative_humidity_2m", "%"),
    precipitation: measure("precipitation_probability", "%"),
  });
}
