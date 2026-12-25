// Only the build tool sees this postfix program. Emit both the f64 instructions
// and the JS fallback from it so they agree on precedence and operand order.
export type NumericOp = '+' | '-' | '*' | '/';
export type NumericInstruction = NumericOp | number | 'x' | 'y';

const opcodes = new Map<NumericOp, number>([
  ['+', 0xa0],
  ['-', 0xa1],
  ['*', 0xa2],
  ['/', 0xa3],
]);

// Section and function lengths use unsigned LEB128, including when a sequence
// of f64 literals pushes the body over the single-byte boundary.
function lengthBytes(size: number) {
  const bytes: number[] = [];
  while (size >= 128) {
    bytes.push(0x80 | (size & 127));
    size = Math.floor(size / 128);
  }
  bytes.push(size);
  return bytes;
}

// A single exported function, with no imports, memory, tables or start code.
function moduleBytes(arity: number, body: number[]) {
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  const params = Array(arity).fill(0x7c); // f64
  const types = [1, 5 + arity, 1, 0x60, arity, ...params, 1, 0x7c];
  const functions = [3, 2, 1, 0]; // function 0 has type 0
  const exports = [7, 5, 1, 1, 102, 0, 0]; // export "f"
  const code = [1, ...lengthBytes(body.length), ...body];
  return [...header, ...types, ...functions, ...exports, 10, ...lengthBytes(code.length), ...code];
}

export function emitNumericKernel(name: string, program: readonly NumericInstruction[]): string {
  if (typeof name !== 'string' || !/^_[\w$]+$/.test(name))
    throw new TypeError('Invalid kernel name');
  const stack: string[] = [];
  const body = [0]; // no local variable declarations
  let arity = 0;
  for (const token of program) {
    if (token === 'x' || token === 'y') {
      const index = token === 'x' ? 0 : 1;
      if (index !== arity) throw new TypeError('Kernel operands must be x followed by optional y');
      arity++;
      body.push(0x20, index); // local.get
      stack.push(token);
    } else if (typeof token === 'number') {
      if (!Number.isFinite(token)) throw new TypeError('Invalid kernel literal');
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setFloat64(0, token, true);
      body.push(0x44, ...bytes); // f64.const, little endian
      stack.push(Object.is(token, -0) ? '(-0)' : token < 0 ? `(${token})` : String(token));
    } else {
      const opcode = opcodes.get(token);
      if (opcode === undefined || stack.length < 2) throw new TypeError('Invalid kernel operation');
      const right = stack.pop()!;
      const left = stack.pop()!;
      stack.push(`(${left}${token}${right})`);
      body.push(opcode);
    }
  }
  if (!arity || stack.length !== 1) throw new TypeError('Invalid kernel result');
  body.push(0x0b); // end
  const bytes = moduleBytes(arity, body);
  const cache = `${name}_fn`;
  const args = arity === 1 ? 'x' : 'x,y';
  // Reserve the cache before touching platform APIs. Denied or missing Wasm
  // stays on JS. Preserve JS coercions even after a successful numeric call.
  return (
    `var ${cache};function ${name}(x,y){` +
    `if(typeof x==="number"${arity === 2 ? '&&typeof y==="number"' : ''}){` +
    `if(${cache}===void 0){${cache}=0;try{var w=globalThis.WebAssembly;` +
    `if(w)${cache}=new w.Instance(new w.Module(new globalThis.Uint8Array([${bytes.join(',')}]))).exports.f;` +
    `}catch{}}if(${cache})return ${cache}(${args});}return ${stack[0]};}`
  );
}
