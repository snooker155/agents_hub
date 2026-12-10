import { describe, expect, it } from 'vitest';
import { highlightCode, isKnownLanguage } from '../highlight';
import { codeLanguageFor } from '../codeLanguage';

// Every language a file's name maps to has a grammar, so a code file opened
// on a Files tab is coloured, not only the handful the chat needed first.

const classesOf = (nodes) => new Set((nodes || []).filter((n) => typeof n !== 'string').map((n) => n.props.className));

describe('highlighting by file name', () => {
  it('names the language of the files a repository holds', () => {
    expect(codeLanguageFor('src/main.go')).toBe('go');
    expect(codeLanguageFor('pyproject.toml')).toBe('toml');
    expect(codeLanguageFor('deploy/Dockerfile')).toBe('dockerfile');
    expect(codeLanguageFor('Dockerfile.agenthub')).toBe('dockerfile');
    expect(codeLanguageFor('Makefile')).toBe('bash');
    expect(codeLanguageFor('notes.txt')).toBe('');
    expect(codeLanguageFor('app.pyc')).toBe('');
  });

  it('has a grammar for every language a file name maps to', () => {
    const names = ['a.py', 'a.js', 'a.jsx', 'a.ts', 'a.tsx', 'a.json', 'a.yaml', 'a.sh', 'a.css', 'a.sql', 'a.go',
      'a.rs', 'a.java', 'a.kt', 'a.c', 'a.cpp', 'a.cs', 'a.rb', 'a.swift', 'a.xml', 'a.toml', 'a.ini', 'Dockerfile',
      'a.vue', 'a.svelte', 'a.lua', 'a.r', 'a.pl', 'a.ps1', 'a.html', 'a.md', 'a.scala', 'a.dart', 'a.conf', 'a.diff'];
    const missing = names.filter((n) => !isKnownLanguage(codeLanguageFor(n)));
    expect(missing).toEqual([]);
  });

  it('colours Go, Rust, TOML and a Dockerfile', async () => {
    const go = classesOf(await highlightCode('package main\n// hi\nfunc main() { x := "a" }\n', 'go'));
    expect(go.has('tok-keyword') && go.has('tok-comment') && go.has('tok-string')).toBe(true);
    const rust = classesOf(await highlightCode('fn main() { let s = "a"; } // done\n', 'rust'));
    expect(rust.has('tok-keyword') && rust.has('tok-string')).toBe(true);
    const toml = classesOf(await highlightCode('# note\n[project]\nname = "hub"\nport = 8200\n', 'toml'));
    expect(toml.has('tok-comment') && toml.has('tok-string')).toBe(true);
    const docker = classesOf(await highlightCode('FROM python:3.12\n# build\nRUN pip install x\n', 'dockerfile'));
    expect(docker.has('tok-keyword') && docker.has('tok-comment')).toBe(true);
  });

  it('leaves an unknown language as plain text', async () => {
    expect(isKnownLanguage('klingon')).toBe(false);
    expect(await highlightCode('x', 'klingon')).toBeNull();
  });
});
