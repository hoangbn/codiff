/** @vitest-environment jsdom */
import { beforeEach, expect, test, vi } from 'vite-plus/test';
import { ReviewSurface } from '../react.ts';
import type { SharedWalkthroughSnapshot } from '../types.ts';
import { createChangedFile } from './helpers/fixtures.ts';
import { renderReact } from './helpers/react.tsx';
import { createReviewSnapshot } from './helpers/review-snapshot.ts';

const viewer = vi.hoisted(() => ({
  anchor: { id: 'reading-anchor' },
  scrollToAnchor: vi.fn(),
}));

vi.mock('@pierre/diffs/react', async (importOriginal) => {
  const React = await import('react');
  return {
    ...(await importOriginal<typeof import('@pierre/diffs/react')>()),
    CodeView: React.forwardRef(function MockCodeView(_props, ref) {
      React.useImperativeHandle(ref, () => ({
        captureScrollAnchor: () => viewer.anchor,
        clearSelectedLines: () => {},
        getInstance: () => undefined,
        scrollTo: () => {},
        scrollToAnchor: viewer.scrollToAnchor,
        setSelectedLines: () => {},
      }));
      return <div className="code-view" />;
    }),
  };
});

beforeEach(() => viewer.scrollToAnchor.mockClear());

const surface = (snapshot: SharedWalkthroughSnapshot, comparisonLoading: boolean) => (
  <ReviewSurface comparisonLoading={comparisonLoading} initialMode="tree" snapshot={snapshot} />
);

test('a comparison that fails to load returns to the reading position', async () => {
  const snapshot = createReviewSnapshot([createChangedFile('report.md')]);
  await using view = await renderReact(surface(snapshot, false));
  await view.rerender(surface(snapshot, true));
  expect(view.container.querySelector('.code-view')).toBeNull();
  await view.rerender(surface(snapshot, false));
  expect(viewer.scrollToAnchor).toHaveBeenCalledExactlyOnceWith(viewer.anchor, 'instant');
});

test('a comparison that loads does not reuse the previous reading position', async () => {
  const files = [createChangedFile('report.md')];
  await using view = await renderReact(surface(createReviewSnapshot(files), false));
  await view.rerender(surface(createReviewSnapshot(files), true));
  await view.rerender(surface(createReviewSnapshot(files), false));
  expect(viewer.scrollToAnchor).not.toHaveBeenCalled();
});
