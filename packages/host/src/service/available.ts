import { join } from "node:path";
import { kernels, type Kernel } from "../capabilities.js";
import { configSchema, createConfiguredRuntimes } from "./config.js";

/**
 * The kernels this machine can start now with a runtime that names only the kernel and a working directory. Each
 * adapter answers for itself: the command it runs is on PATH, or it runs none. A kernel that needs more settings
 * (a gateway address) is not listed, and nothing is said about a kernel's sign-in.
 */
export async function availableKernels(cwd = process.cwd()): Promise<Kernel[]> {
  const found: Kernel[] = [];
  for (const kernel of kernels) {
    const config = configSchema.safeParse({ runtimes: [{ id: kernel, kernel, cwd }] });
    if (!config.success) continue;
    const [runtime] = createConfiguredRuntimes(config.data, join(cwd, "host.json"));
    try {
      if ((await runtime!.inspect?.())?.available) found.push(kernel);
    } finally {
      await runtime!.close();
    }
  }
  return found;
}
