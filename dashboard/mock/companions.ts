import { readFile } from 'node:fs/promises';
import contract from '../src/chat/companion-contract.json';
import type { CompanionSpecies } from '../src/chat/companion-types';

export async function companionAsset(id: CompanionSpecies) {
  try {
    const bytes = await readFile(new URL(`../../chatd/companions/${id}.glb`, import.meta.url));
    return { bytes, fixture: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { bytes: fixture(id), fixture: true };
  }
}

// Dashboard-only checkouts can exercise the same GLB loader with a tiny skinned
// stand-in. Mark the response so visual tests cannot mistake it for production art.
function fixture(companionId: CompanionSpecies) {
  const { bones, morphs, rigVersion } = contract;
  const extras = { rigVersion, companionId };
  const joints = bones.map((_, i) => i + 1);
  const chunks: Buffer[] = [];
  const bufferViews: object[] = [], accessors: object[] = [];
  let length = 0;
  function view(bytes: Buffer) {
    const pad = (4 - bytes.length % 4) % 4;
    chunks.push(bytes, Buffer.alloc(pad));
    const i = bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
    length += bytes.length + pad;
    return i - 1;
  }
  function attribute(width: number, values: number[], joint = false, bounds = false) {
    const bytes = joint ? Buffer.from(values) : Buffer.from(new Float32Array(values).buffer);
    const xyz = [0, 1, 2].map(axis => values.filter((_, i) => i % 3 === axis));
    return accessors.push({ bufferView: view(bytes), componentType: joint ? 5121 : 5126,
      count: values.length / width, type: 'VEC' + width,
      ...(bounds ? { min: xyz.map(a => Math.min(...a)), max: xyz.map(a => Math.max(...a)) } : {}),
    }) - 1;
  }
  const images = [
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaPgPAAODAgAApfuJAAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4f50BAASvAdfA0BA+AAAAAElFTkSuQmCC',
  ].map(data => ({ bufferView: view(Buffer.from(data, 'base64')), mimeType: 'image/png' }));
  const materials: object[] = [];
  const meshes = contract.meshes.map((name, i) => {
    const eye = ['Eyes', 'Iris', 'Pupil', 'Cornea'].includes(name);
    const face = name === 'Face', glass = name === 'Cornea';
    const y = [.22, .65, .66, .66, .66, .66, .51, .88][i];
    const radius = [.21, .3, .075, .06, .04, .07, .045, .12][i];
    const color = [0xaa6030, 0xee9933, 0xfafafa, 0x75441a, 0x080808, 0xffffff, 0x432121, 0xaa6030][i];
    const positions: number[] = [], normals: number[] = [], uv: number[] = [], skin: number[] = [], weights: number[] = [];
    for (const x of eye || name === 'Groom' ? [-.12, .12] : [0]) {
      const side = x > 0 ? '_L' : '_R';
      const bone = name === 'Pupil' ? 'Pupil' + side : eye && !glass ? 'Eye' + side : 'Head';
      const joint = bones.findIndex(b => b.name === bone);
      for (let k = 0; k < 8; k++) {
        for (const n of [-1, k, k + 1]) {
          const u = n < 0 ? 0 : Math.cos(n * Math.PI / 4), v = n < 0 ? 0 : Math.sin(n * Math.PI / 4);
          positions.push(x + radius * u, y + radius * v, i * .02);
          normals.push(0, 0, 1);
          uv.push(.5 + .5 * u, .5 + .5 * v);
          skin.push(joint, 0, 0, 0);
          weights.push(1, 0, 0, 0);
        }
      }
    }
    const attributes = { POSITION: attribute(3, positions, false, true), NORMAL: attribute(3, normals),
      TEXCOORD_0: attribute(2, uv), JOINTS_0: attribute(4, skin, true), WEIGHTS_0: attribute(4, weights) };
    const delta = face ? attribute(3, positions.map(() => 0), false, true) : 0;
    materials.push({ pbrMetallicRoughness: { metallicFactor: 0,
      baseColorFactor: [...[16, 8, 0].map(n => ((color >> n) & 255) / 255), glass ? .1 : 1],
      baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 2 } },
      normalTexture: { index: 1 }, occlusionTexture: { index: 2 }, alphaMode: glass ? 'BLEND' : 'OPAQUE' });
    return { name, primitives: [{ attributes, material: i, targets: face ? morphs.map(() => ({ POSITION: delta })) : undefined }],
      ...(face ? { extras: { targetNames: morphs }, weights: morphs.map(() => 0) } : {}) };
  });
  const nodes = [{ name: 'Companion', extras, children: [1, ...meshes.map((_, i) => i + bones.length + 1)] },
    ...bones.map(({ name }, i) => {
      const children = joints.filter(j => bones[j - 1].parent === name);
      return { name, children: children.length ? children : undefined, extras: i ? undefined : extras };
    }), ...meshes.map(({ name }, mesh) => ({ name, mesh, skin: 0 }))];
  const json = JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes, meshes,
    skins: [{ joints, skeleton: 1 }], images, materials, textures: images.map((_, source) => ({ source })),
    buffers: [{ byteLength: length }], bufferViews, accessors });
  const header = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const words = (...values: number[]) => Buffer.from(new Uint32Array(values).buffer);
  return Buffer.concat([words(0x46546c67, 2, 28 + header.length + length, header.length, 0x4e4f534a),
    header, words(length, 0x004e4942), ...chunks]);
}
