import { describe, expect, it } from 'vitest';
import { fileKindOf, fileTypeLook } from '../fileType';

describe('the kind of a file', () => {
  it('goes by the extension, whatever mime type was guessed', () => {
    expect(fileKindOf({ name: 'fib.rs', mime_type: 'application/rls-services+xml' })).toBe('code');
    expect(fileKindOf({ name: 'docs/plan.md' })).toBe('document');
    expect(fileKindOf({ name: 'photo.PNG' })).toBe('image');
    expect(fileKindOf({ name: 'report.pdf' })).toBe('pdf');
    expect(fileKindOf({ name: 'rows.csv' })).toBe('sheet');
    expect(fileKindOf({ name: 'settings.json' })).toBe('data');
    expect(fileKindOf({ name: 'bundle.tar.gz' })).toBe('archive');
    expect(fileKindOf({ name: 'Dockerfile' })).toBe('code');
  });

  it('falls back to the mime type, then to a plain file', () => {
    expect(fileKindOf({ name: 'scan', mime_type: 'image/tiff' })).toBe('image');
    expect(fileKindOf({ name: 'notes', mime_type: 'text/plain' })).toBe('document');
    expect(fileKindOf({ name: 'blob' })).toBe('other');
    expect(fileKindOf()).toBe('other');
  });

  it('has an icon and a tile for every kind', () => {
    ['a.png', 'a.mp4', 'a.mp3', 'a.pdf', 'a.csv', 'a.json', 'a.zip', 'a.md', 'a.py', 'a'].forEach((name) => {
      const look = fileTypeLook({ name });
      expect(look.icon).toBeTruthy();
      expect(look.tile).toMatch(/bg-/);
    });
  });
});
