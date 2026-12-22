// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { h, render } from 'preact';
import { TreeView } from './TreeView';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let root: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    render(null, root);
    root.remove();
    root = null;
  }
});

describe('TreeView', () => {
  it('shows an entry and a folder that share the same path', async () => {
    root = document.createElement('div');
    document.body.appendChild(root);

    let selected: string | null = null;
    const props = {
      selectedPath: null as string | null,
      searchQuery: '',
      onSelect: (path: string) => {
        selected = path;
      },
      onContextMenu: () => {},
    };

    // Update from empty to the colliding entries, like after an import.
    render(h(TreeView, { ...props, entries: [] }), root);
    const entries = [
      { path: 'X' },
      { path: 'X/X' },
      { path: 'X/claude' },
      { path: 'Other/thing' },
    ];
    render(h(TreeView, { ...props, entries }), root);
    await tick();

    const folder = root.querySelector(
      '.tree-item[data-node-type="folder"][data-path="X"]'
    ) as HTMLElement | null;
    const leaf = root.querySelector(
      '.tree-item[data-node-type="entry"][data-path="X"]'
    ) as HTMLElement | null;

    expect(folder).not.toBeNull();
    expect(leaf).not.toBeNull();
    expect(folder!.querySelector('.name')?.textContent).toBe('X/');
    expect(leaf!.querySelector('.name')?.textContent).toBe('X');

    // Expanding the folder reveals all entries under X, including X/X.
    folder!.click();
    await tick();
    expect(
      root.querySelector('.tree-item[data-node-type="entry"][data-path="X/X"]')
    ).not.toBeNull();
    expect(
      root.querySelector('.tree-item[data-node-type="entry"][data-path="X/claude"]')
    ).not.toBeNull();

    // Clicking the root entry selects it; clicking the folder only toggles it.
    leaf!.click();
    await tick();
    expect(selected).toBe('X');

    folder!.click();
    await tick();
    expect(selected).toBe('X');
  });
});
