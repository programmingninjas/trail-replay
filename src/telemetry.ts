import type { Telemetry } from './replay.js';

export function telemetryDisplay(panel: HTMLElement) {
  const speed = panel.querySelector<HTMLElement>('[data-speed]')!;
  const distance = panel.querySelector<HTMLElement>('[data-distance]')!;
  const speedGroup = speed.closest<HTMLElement>('div')!;

  return (data: Telemetry) => {
    const speedText = data.speed?.toFixed(0);
    const distanceText = (data.distance / 1000).toFixed(2);
    if (speedText !== undefined && speedText !== speed.textContent) speed.textContent = speedText;
    if (distanceText !== distance.textContent) distance.textContent = distanceText;
    const hideSpeed = speedText === undefined;
    if (speedGroup.hidden !== hideSpeed) speedGroup.hidden = hideSpeed;
    if (panel.hidden) panel.hidden = false;
  };
}
