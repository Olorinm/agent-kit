import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { readFile } from "node:fs/promises";

const formats = new Map([["image/heic", "HEIC"], ["image/heif", "HEIF"], ["image/tiff", "TIFF"],
  ["image/bmp", "BMP"], ["image/x-ms-bmp", "BMP"], ["image/x-bmp", "BMP"]]);
export const convertibleImage = (mediaType: string) => formats.has(mediaType.toLowerCase());
let queue = Promise.resolve();

export function convertImage(data: string, mediaType: string, signal: AbortSignal): Promise<string> {
  const task = queue.then(async () => {
    signal.throwIfAborted();
    if (data.length > 24 * 1024 * 1024) throw new Error("image_input_too_large");
    const worker = new Worker(new URL("./convert-image.js", import.meta.url), {
      workerData: { task: "claude-image", data, format: formats.get(mediaType.toLowerCase()) }, execArgv: [],
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    try {
      return await new Promise<string>((resolve, reject) => {
        const abort = () => reject(deadline.reason);
        deadline.addEventListener("abort", abort, { once: true });
        worker.once("message", (result: string) => resolve(result));
        worker.once("error", () => reject(new Error("image_conversion_failed")));
        worker.once("exit", () => {
          deadline.removeEventListener("abort", abort);
          reject(new Error("image_conversion_failed"));
        });
        if (deadline.aborted) abort();
      });
    } finally { await worker.terminate(); }
  });
  queue = task.then(() => {}, () => {});
  return task;
}

if (!isMainThread && parentPort && workerData?.task === "claude-image") {
  const { ImageMagick, MagickReadSettings, MagickFormat, ResourceLimits, initializeImageMagick } = await import("@imagemagick/magick-wasm");
  await initializeImageMagick(await readFile(new URL(import.meta.resolve("@imagemagick/magick-wasm/magick.wasm"))));
  ResourceLimits.memory = 128n * 1024n * 1024n;
  ResourceLimits.width = ResourceLimits.height = 16384n;
  ResourceLimits.disk = 0n;
  const settings = new MagickReadSettings();
  settings.format = workerData.format;
  settings.frameCount = 1;
  ImageMagick.read(Buffer.from(workerData.data, "base64"), settings, image => {
    image.autoOrient();
    if (Math.max(image.width, image.height) > 1568) image.resize(1568, 1568);
    image.strip();
    parentPort!.postMessage(image.write(MagickFormat.Png, bytes => Buffer.from(bytes).toString("base64")));
  });
}
