import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Input } from './Input';
import { Textarea } from './Textarea';

describe.each([
  ['Input', <Input key="i" aria-label="field" />],
  ['Textarea', <Textarea key="t" aria-label="field" />],
])('%s', (_name, control) => {
  it('is 16px on mobile so iOS does not zoom on focus, 14px from md', () => {
    render(control);

    const field = screen.getByLabelText('field');

    expect(field).toHaveClass('text-base', 'md:text-sm');
    expect(field.classList).not.toContain('text-sm');
  });
});
