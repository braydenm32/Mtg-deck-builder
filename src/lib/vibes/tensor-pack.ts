/*
 * Reader for the "TPK1" tensor files that scripts/vibes/tensor_pack.py writes: a JSON header, then
 * float32 tensors and int8 matrices with one float32 scale per row (value = int8 * scale).
 */

export type Tensor =
  | { dtype: "f32"; shape: number[]; data: Float32Array }
  | { dtype: "i8"; shape: number[]; data: Int8Array; scales: Float32Array };

export type TensorPack = { meta: Record<string, unknown>; tensors: Map<string, Tensor> };

type Entry = { dtype: "f32" | "i8"; shape: number[]; offset: number; scales?: number };

export function readTensorPack(buf: Uint8Array): TensorPack {
  const magic = String.fromCharCode(...buf.subarray(0, 4));
  if (magic !== "TPK1") throw new Error("Not a tensor pack");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const headerLen = view.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(buf.subarray(8, 8 + headerLen))) as { meta: Record<string, unknown>; tensors: Record<string, Entry> };
  let start = 8 + headerLen;
  start += (16 - (start % 16)) % 16;
  // Copy into an aligned buffer once, so every tensor is a view without further copies.
  const data = new Uint8Array(buf.byteLength - start);
  data.set(buf.subarray(start));
  const tensors = new Map<string, Tensor>();
  for (const [name, e] of Object.entries(header.tensors)) {
    const n = e.shape.reduce((a, b) => a * b, 1);
    if (e.dtype === "f32") tensors.set(name, { dtype: "f32", shape: e.shape, data: new Float32Array(data.buffer, e.offset, n) });
    else tensors.set(name, { dtype: "i8", shape: e.shape, data: new Int8Array(data.buffer, e.offset, n), scales: new Float32Array(data.buffer, e.scales!, e.shape[0]) });
  }
  return { meta: header.meta, tensors };
}
