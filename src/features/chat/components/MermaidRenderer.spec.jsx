import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MermaidRenderer from './MermaidRenderer';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  parseAsync: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));
vi.mock('../../../context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false }),
}));

describe('MermaidRenderer', () => {
  beforeEach(() => {
    mermaidMock.initialize.mockReset();
    mermaidMock.parseAsync.mockReset().mockResolvedValue(true);
    mermaidMock.render.mockReset().mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><foreignObject>unsafe</foreignObject><text>safe</text></svg>',
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it('sanitizes Mermaid output and uses strict rendering settings', async () => {
    const { container } = render(<MermaidRenderer content="graph TD; A-->B" />);

    await waitFor(() => expect(container.querySelector('svg')).toBeInTheDocument());

    expect(mermaidMock.initialize).toHaveBeenCalledWith(expect.objectContaining({
      securityLevel: 'strict',
      suppressErrorRendering: true,
      htmlLabels: false,
    }));
    expect(container.querySelector('script')).not.toBeInTheDocument();
    expect(container.querySelector('foreignObject')).not.toBeInTheDocument();
    expect(container.querySelector('text')).toHaveTextContent('safe');
  });

  it('rejects oversized diagrams before invoking the parser', async () => {
    render(<MermaidRenderer content={'A'.repeat(20_001)} />);

    expect(await screen.findByText('Diagram is too large to render safely')).toBeInTheDocument();
    expect(mermaidMock.parseAsync).not.toHaveBeenCalled();
    expect(mermaidMock.render).not.toHaveBeenCalled();
  });

  it('accepts error styles and error-related labels inside an otherwise valid diagram', async () => {
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><style>.error-icon { fill: red; }</style><text>Syntax error in text</text></svg>',
    });
    const { container } = render(<MermaidRenderer content="graph TD; A-->B" />);
    await waitFor(() => expect(container.querySelector('svg text')).toHaveTextContent('Syntax error in text'));
    expect(screen.queryByText('Diagram Error')).not.toBeInTheDocument();
  });

  it('rejects an actual error SVG returned without a thrown parser error', async () => {
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><path class="error-icon" d="M0,0L1,1"/><text class="error-text">Syntax error in text</text></svg>',
    });
    render(<MermaidRenderer content="graph TD; broken" />);
    expect(await screen.findByText('Invalid Mermaid syntax')).toBeInTheDocument();
  });
});
