/** @vitest-environment jsdom */
import { expect, test } from 'vite-plus/test';
import { ReviewSurface } from '../react.ts';
import { createChangedFile } from './helpers/fixtures.ts';
import { renderReact, waitFor } from './helpers/react.tsx';
import { createReviewSnapshot } from './helpers/review-snapshot.ts';

const environment = globalThis as typeof globalThis & { ResizeObserver?: typeof ResizeObserver };
environment.ResizeObserver ??= class ResizeObserver {
  disconnect() {}
  observe() {}
  unobserve() {}
};
HTMLElement.prototype.scrollTo ??= function () {};

test('a host can place the review sidebar and its toggle on the right', async () => {
  window.localStorage.clear();
  await using view = await renderReact(
    <ReviewSurface
      initialMode="tree"
      sidebarPosition="right"
      snapshot={createReviewSnapshot([createChangedFile('report.md')])}
    />,
  );
  const shell = view.container.querySelector<HTMLElement>('.app-shell');
  expect(shell?.dataset.sidebarPosition).toBe('right');
  await waitFor(() => expect(shell?.style.gridTemplateColumns).toBe('minmax(0px, 1fr) 0px 292px'));
  const toggle = view.container.querySelector('.review-top-bar-right > .sidebar-toggle-button');
  expect(toggle?.querySelector('svg')?.getAttribute('transform')).toBe('scale(-1, 1)');
});
