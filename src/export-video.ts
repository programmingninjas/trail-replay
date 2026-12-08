import { spawn } from 'node:child_process';
import { rename, rm } from 'node:fs/promises';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { FPS, FRAME_COUNT, HEIGHT, WIDTH } from './replay.js';
import type { Scene } from './replay.js';

const softwareGraphics = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const softwareEncoder = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-threads', '4'];
const hardwareEncoder = ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '0'];
const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
const forceSoftware = process.env.TRAIL_REPLAY_SOFTWARE_EXPORT === '1';

let nvencAvailable: Promise<boolean> | undefined;

function encoderOptions() {
  if (forceSoftware) return Promise.resolve(softwareEncoder);
  nvencAvailable ??= new Promise<boolean>((resolve) => {
    const probe = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', `color=size=${WIDTH}x${HEIGHT}:rate=${FPS}`,
      '-frames:v', '1', ...hardwareEncoder, '-pix_fmt', 'yuv420p', '-f', 'null', '-',
    ], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    probe.once('error', () => resolve(false));
    probe.once('close', (code) => resolve(code === 0));
  });
  return nvencAvailable.then((available) => available ? hardwareEncoder : softwareEncoder);
}

async function openRenderer(renderUrl: string, scene: Scene, hardware: boolean) {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH,
    args: hardware ? ['--enable-gpu'] : softwareGraphics,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
    });
    const origin = new URL(renderUrl).origin;
    await page.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      return route.abort();
    });
    await page.addInitScript((initial) => {
      (window as unknown as { replayScene: Scene }).replayScene = initial;
    }, scene);
    await page.goto(renderUrl);
    await page.waitForFunction(() => 'replayRender' in window, { timeout: 30_000 });
    await page.evaluate(() => {
      return (window as unknown as { replayRender: { ready: Promise<void> } }).replayRender.ready;
    });
    const graphics = await page.evaluate(() => {
      const gl = document.querySelector<HTMLCanvasElement>('#render-map canvas')?.getContext('webgl2');
      const details = gl?.getExtension('WEBGL_debug_renderer_info');
      return details ? String(gl?.getParameter(details.UNMASKED_RENDERER_WEBGL)) : undefined;
    });
    return { browser, page, graphics };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

export async function exportVideo(
  renderUrl: string,
  scene: Scene,
  destination: string,
  progress: (value: number, message: string) => void,
) {
  const partial = destination + '.partial';
  const nativeGpu = process.platform === 'win32' && !forceSoftware;
  let browser: Browser | undefined;
  const deadline = setTimeout(() => { void browser?.close().catch(() => {}); }, 15 * 60_000);
  let encoder: ReturnType<typeof spawn> | undefined;
  let finished: Promise<void> | undefined;
  try {
    const renderer = await openRenderer(renderUrl, scene, nativeGpu).catch((error) => {
      if (!nativeGpu) throw error;
      console.warn('GPU graphics unavailable, retrying with software:', error);
      return openRenderer(renderUrl, scene, false);
    });
    browser = renderer.browser;
    const { page, graphics } = renderer;
    const selectedEncoder = await encoderOptions();
    const gpu = graphics && !/swiftshader|llvmpipe|software rasterizer|basic render driver/i.test(graphics);
    const renderMessage = gpu ? 'Rendering your MP4 on GPU' : 'Rendering your MP4';
    console.log(`Video export graphics: ${graphics ?? 'unknown'}; encoder: ${selectedEncoder[1]}`);
    progress(0, renderMessage);
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-vf', 'scale=in_range=full:out_range=limited:in_color_matrix=bt601:out_color_matrix=bt709',
      '-an', ...selectedEncoder, '-pix_fmt', 'yuv420p',
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-movflags', '+faststart', '-f', 'mp4', partial,
    ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, timeout: 15 * 60_000 });
    encoder = child;
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
    child.stdin.on('error', () => {});
    const completion = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}`));
      });
    });
    finished = completion;
    void completion.catch(() => {});

    let previousWrite = Promise.resolve();
    for (let frame = 0; frame < FRAME_COUNT; frame++) {
      await page.evaluate((fraction) => {
        return (window as unknown as { replayRender: { frame: (value: number) => Promise<void> } }).replayRender.frame(fraction);
      }, frame / (FRAME_COUNT - 1));
      const image = await page.screenshot({ type: 'jpeg', quality: 92 });
      await previousWrite;
      previousWrite = new Promise<void>((resolve, reject) => {
        child.stdin.write(image, (error) => error ? reject(error) : resolve());
      });
      void previousWrite.catch(() => {});
      progress((frame + 1) / FRAME_COUNT * 0.98, renderMessage);
    }
    await previousWrite;
    progress(0.99, 'Finishing video');
    child.stdin.end();
    await completion;
    await rename(partial, destination);
  } finally {
    clearTimeout(deadline);
    if (encoder?.exitCode === null && encoder.signalCode === null) encoder.kill();
    await finished?.catch(() => {});
    await browser?.close().catch(() => {});
    await rm(partial, { force: true });
  }
}
