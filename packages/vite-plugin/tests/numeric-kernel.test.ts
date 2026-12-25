import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vite-plus/test';
import { emitNumericKernel, type NumericInstruction } from '../src/numeric-kernel.ts';

type Kernel = (x: unknown, y?: unknown) => unknown;

// Only tests execute generated source. The generated code itself cannot use
// string compilation, even in the sandbox which permits Wasm compilation.
function load(program: readonly NumericInstruction[], globals: object = {}, wasm = true): Kernel {
  const code = emitNumericKernel('__purity_kernel_0', program);
  return runInNewContext(`"use strict";${code};__purity_kernel_0`, globals, {
    contextCodeGeneration: { strings: false, wasm },
  });
}

describe('SV2-012 — build-time f64 kernels', () => {
  it('constructs an import-free module on first numeric use, then reuses its real export', () => {
    let builds = 0;
    let calls = 0;
    class ObservedInstance {
      exports;
      constructor(module: WebAssembly.Module) {
        builds++;
        expect(WebAssembly.Module.imports(module)).toEqual([]);
        expect(WebAssembly.Module.exports(module)).toEqual([{ name: 'f', kind: 'function' }]);
        const f = new WebAssembly.Instance(module).exports.f as Kernel;
        this.exports = {
          f(x: number, y: number) {
            calls++;
            return f(x, y);
          },
        };
      }
    }
    const kernel = load(['x', 'y', '+', 2, '*'], {
      WebAssembly: { Module: WebAssembly.Module, Instance: ObservedInstance },
    });
    expect(builds).toBe(0);
    expect(kernel('1', 2)).toBe(24);
    expect(builds).toBe(0);
    expect(kernel(1, 2)).toBe(6);
    expect(kernel(2, 4)).toBe(12);
    expect(kernel('1', 2)).toBe(24);
    expect(builds).toBe(1);
    expect(calls).toBe(2);
  });

  it('does not retry module construction when unavailable or denied', () => {
    let attempts = 0;
    function Denied() {
      attempts++;
      throw new WebAssembly.CompileError('denied for this fixture');
    }
    const program = ['x', 'y', '+'] as const;
    for (const kernel of [
      load(program, { WebAssembly: { Module: Denied } }),
      load(program, { WebAssembly: undefined }),
      load(program, {}, false),
    ]) {
      expect(kernel(2, 3)).toBe(5);
      expect(kernel(-1, 2)).toBe(1);
      expect(kernel('2', 3)).toBe('23');
      expect(kernel(3n, 5n)).toBe(8n);
      expect(() => kernel(3n, 1)).toThrow();
    }
    expect(attempts).toBe(1);
  });

  it('preserves f64 operation order, signed zeros and exceptional results on both paths', () => {
    const program = [0.25, 'x', '+', -3.5, '-', 'y', '/', 1.25, '*'] as const;
    const values = [2, -3.75, 0, -0, Number.MIN_VALUE, Number.MAX_VALUE, Infinity, -Infinity, NaN];
    for (const wasm of [true, false]) {
      const kernel = load(program, {}, wasm);
      const reciprocal = load(['x', -0, '/'], {}, wasm);
      const negative = load(['x', -3, '-'], {}, wasm);
      for (const x of values) {
        for (const y of values) expect(kernel(x, y)).toBe(((0.25 + x - -3.5) / y) * 1.25);
        expect(reciprocal(x)).toBe(x / -0);
        expect(negative(x)).toBe(x - -3);
      }
    }
  });

  it('preserves JS operand coercion for non-numeric inputs', () => {
    const kernel = load(['x', 'y', '+']);
    const log: string[] = [];
    const operand = (s: string) => ({
      [Symbol.toPrimitive]() {
        log.push(s);
        return s;
      },
    });
    expect(kernel(2, 3)).toBe(5);
    expect(kernel(operand('a'), operand('b'))).toBe('ab');
    expect(log).toEqual(['a', 'b']);
    expect(kernel(null, false)).toBe(0);
    expect(() => kernel(Symbol(), 1)).toThrow();
  });

  it('emits stable valid Wasm when the code and function sizes exceed a single byte', () => {
    const program: NumericInstruction[] = ['x'];
    for (let i = 1; i <= 24; i++) program.push(i, '+');
    const code = emitNumericKernel('_fn', program);
    expect(emitNumericKernel('_fn', [...program])).toBe(code);
    const context: { __purity_kernel_0_fn?: Kernel } = {};
    expect(load(program, context)(1)).toBe(301);
    expect(context.__purity_kernel_0_fn?.(2)).toBe(302);
  });

  it('rejects malformed names, untrusted tokens and invalid stacks before emitting code', () => {
    for (const name of ['', 'for', 'x-y', '_fn()', '_fn\n', '_fn.x', '_fn=1;']) {
      expect(() => emitNumericKernel(name, ['x'])).toThrow(/kernel name/);
    }
    const invalid = [
      [],
      [1],
      ['x', 'y'],
      ['y'],
      ['x', 'x', '+'],
      ['x', 'y', '+', 'y', '*'],
      ['x', '+'],
      [NaN, 'x', '+'],
      ['x', Infinity, '-'],
      ['x', 'y', '__proto__'],
      ['x', 'y', 'constructor'],
      ['x', 'y', '%'],
      [
        'x',
        {
          toString() {
            return 'x';
          },
        },
        '+',
      ],
    ];
    for (const program of invalid) {
      expect(() => emitNumericKernel('_fn', program as NumericInstruction[])).toThrow(TypeError);
    }
  });
});
