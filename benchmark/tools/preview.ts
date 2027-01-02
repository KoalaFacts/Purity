import { resolve } from 'node:path';

export async function withProductionPreview(run: (url: URL) => Promise<void>) {
  const { preview } = await import('vite');
  const server = await preview({
    configFile: false,
    root: resolve(import.meta.dirname, '..'),
    base: '/Purity/',
    preview: { host: '127.0.0.1', port: 0, open: false },
  });
  try {
    await run(new URL(server.resolvedUrls!.local[0]!));
  } finally {
    await server.close();
  }
}
