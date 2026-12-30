// The only Three.js boundary. No animation clock or audio ownership lives here.
import {
  ACESFilmicToneMapping, Bone, DirectionalLight, Euler, HemisphereLight, LoadingManager,
  Mesh, MeshStandardMaterial, PerspectiveCamera, Quaternion, Scene, ShaderMaterial,
  SkinnedMesh, SRGBColorSpace, Texture, TextureLoader, WebGLRenderer,
  type BufferGeometry, type Material, type Object3D, type Skeleton,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  COMPANION_BONES, COMPANION_MESHES, COMPANION_MORPHS, RIG_VERSION,
  type CompanionSpecies, type RigPose,
} from './companion-types';

// Head-weighted glass. Reflect the camera ray into two fixed studio panels so
// the iris can track a speaker without taking its highlights along for the ride.
function cornea(geometry: BufferGeometry) {
  // The caps follow the outward slope of the cheeks. Fit an optical dome
  // over each cap in bind space to keep both lights visible in both eyes.
  const positions = geometry.getAttribute('position');
  const normals = geometry.getAttribute('normal');
  let inner = Infinity, outer = 0, bottom = Infinity, top = -Infinity;
  for (let i = 0; i < positions.count; i++) {
    const x = Math.abs(positions.getX(i)), y = positions.getY(i);
    inner = Math.min(inner, x);
    outer = Math.max(outer, x);
    bottom = Math.min(bottom, y);
    top = Math.max(top, y);
  }
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i);
    const u = (2 * x - Math.sign(x) * (inner + outer)) / (outer - inner);
    const v = (2 * positions.getY(i) - (top + bottom)) / (top - bottom);
    normals.setXYZ(i, u, v, Math.sqrt(Math.max(.04, 1 - u * u - v * v)));
  }
  return new ShaderMaterial({
    transparent: true, depthWrite: false,
    vertexShader: `
      #include <skinning_pars_vertex>
      varying vec3 vWorld;
      varying vec3 vNormalWorld;
      void main() {
        #include <beginnormal_vertex>
        #include <skinbase_vertex>
        #include <skinnormal_vertex>
        #include <begin_vertex>
        #include <skinning_vertex>
        vNormalWorld = mat3(modelMatrix) * objectNormal;
        vec4 world = modelMatrix * vec4(transformed, 1.);
        vWorld = world.xyz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }`,
    fragmentShader: `
      varying vec3 vWorld;
      varying vec3 vNormalWorld;
      float panel(vec3 ray, vec3 axis, vec2 extent) {
        vec3 right = normalize(cross(vec3(0.,1.,0.), axis));
        vec2 uv = vec2(dot(ray, right), dot(ray, cross(axis, right))) / extent;
        float d = sqrt(length(uv * uv));
        float edge = min(0.7, fwidth(d) * 0.5);
        return step(0., dot(ray, axis)) * (1. - smoothstep(.56 - edge, 1. + edge, d));
      }
      void main() {
        vec3 n = normalize(vNormalWorld);
        vec3 v = normalize(cameraPosition - vWorld);
        vec3 ray = reflect(-v, n);
        float key = panel(ray, normalize(vec3(-.64,.82,.62)), vec2(.32,.39));
        float fill = panel(ray, normalize(vec3(.71,.34,.81)), vec2(.16,.19));
        float fresnel = pow(1. - clamp(dot(n, v), 0., 1.), 4.);
        float sky = smoothstep(.22, 1., ray.y);
        vec3 tint = mix(vec3(.18,.34,.55), vec3(.54,.72,1.), sky);
        vec3 light = tint + key * vec3(5.,4.7,4.1) + fill * vec3(2.,2.8,4.);
        gl_FragColor = vec4(light, min(1., .018 + .11 * sky + .55 * fresnel + key + .86 * fill));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
}

// Keep the baked comb normals and occlusion. Soften the terminator and add
// a thin grazing lobe tinted by the coat, all within the existing PBR pass.
function softenCoat(material: MeshStandardMaterial) {
  material.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
      float edge = 1. - saturate(dot(normal, normalize(vViewPosition)));
      outgoingLight -= .52 * totalSpecular;
      outgoingLight += diffuseColor.rgb * (.055 + .23 * edge * edge);
      outgoingLight += vec3(.074,.091,.12) * edge * edge * edge;
      #include <opaque_fragment>
    `);
  };
}

function release(root: Object3D, detach = true) {
  const resources = new Set<BufferGeometry | Material | Texture | Skeleton>();
  root.traverse(node => {
    if (!(node instanceof Mesh)) return;
    resources.add(node.geometry);
    if (node instanceof SkinnedMesh && node.skeleton) resources.add(node.skeleton);
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      resources.add(material);
      for (const value of Object.values(material)) if (value instanceof Texture) resources.add(value);
    }
  });
  if (detach) root.removeFromParent();
  for (const resource of resources) resource.dispose();
}

function bindModel(root: Object3D, id: CompanionSpecies) {
  const bones = COMPANION_BONES.map(name => {
    const bone = root.getObjectByName(name);
    if (!(bone instanceof Bone)) throw Error(`Missing bone ${name}`);
    return { bone, position: bone.position.clone(), rotation: bone.quaternion.clone(), scale: bone.scale.clone() };
  });
  const meta = root.children[0].userData;
  if (meta.rigVersion !== RIG_VERSION || meta.companionId !== id) throw Error('Incompatible companion');
  for (const name of COMPANION_MESHES) {
    const mesh = root.getObjectByName(name);
    if (!(mesh instanceof SkinnedMesh)) throw Error(`Missing mesh ${name}`);
    // Always in frame. Avoid building a CPU-skinned bounding sphere.
    mesh.frustumCulled = false;
    if (name === 'Cornea') continue;
    const m = mesh.material;
    const coat = name === 'Body' || name === 'Face' || name === 'Groom';
    if (!(m instanceof MeshStandardMaterial) || !m.map || !m.aoMap || !m.roughnessMap ||
        !m.metalnessMap || (coat && !m.normalMap)) throw Error(`Missing textures on ${name}`);
    if (coat) softenCoat(m);
  }
  const face = root.getObjectByName('Face') as SkinnedMesh;
  const weights = face.morphTargetInfluences;
  const indices = COMPANION_MORPHS.map(name => face.morphTargetDictionary?.[name] ?? -1);
  if (!weights || weights.length !== indices.length || indices.some((n, i) => n !== i)) {
    throw Error('Incompatible facial rig');
  }
  const glass = root.getObjectByName('Cornea') as SkinnedMesh;
  (glass.material as Material).dispose();
  glass.material = cornea(glass.geometry);
  return { root, bones, weights, indices };
}

export class CompanionRenderer {
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(30, 1, 0.1, 5);
  private readonly rim = new DirectionalLight(0x9ccaff);
  private readonly rotation = new Euler();
  private readonly delta = new Quaternion();
  private renderer?: WebGLRenderer;
  private model?: ReturnType<typeof bindModel>;
  private generation = 0;
  private lost = false;
  private width = 0;
  private height = 0;
  private docked = false;
  private quality = 1;
  private lastFrame = 0;
  private elapsed = 0;
  private frames = 0;

  constructor(private readonly contextChanged?: (lost: boolean) => void) {}

  mount(canvas: HTMLCanvasElement): void {
    const renderer = this.renderer = new WebGLRenderer({
      canvas, alpha: true, antialias: true, powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    this.camera.position.set(0, .635, 1.74);
    const key = new DirectionalLight(0xffe6c9, 2.15);
    const fill = new DirectionalLight(0xbddaff, 1.05);
    key.position.set(-2.6, 3.4, 3.1);
    fill.position.set(3.2, 1.2, 2.5);
    this.rim.position.set(1.9, 2.4, -2.7);
    this.scene.add(key, fill, this.rim, new HemisphereLight(0xe0edff, 0xffc399, 1.03));
    canvas.addEventListener('webglcontextlost', this.onLoss);
    canvas.addEventListener('webglcontextrestored', this.onRestore);
  }

  private onLoss = (event: Event) => {
    event.preventDefault();
    this.lost = true;
    // Drop Three's dispose listeners while they still belong to this context.
    // Keeping them until a post-restore swap would delete stale VAOs/buffers.
    if (this.model) release(this.model.root, false);
    this.contextChanged?.(true);
  };

  private onRestore = () => {
    // Three reinitializes GL state first. The scene retains its CPU-side data.
    this.lost = false;
    this.lastFrame = 0;
    this.contextChanged?.(false);
  };

  async load(id: CompanionSpecies, url: string, signal: AbortSignal): Promise<void> {
    const request = ++this.generation;
    const current = () => request === this.generation && !signal.aborted && this.renderer;
    const response = await fetch(url, { credentials: 'same-origin', signal });
    if (!response.ok) throw Error(`Companion HTTP ${response.status}`);
    const buffer = await response.arrayBuffer();
    if (!current()) return;
    const manager = new LoadingManager();
    const loader = new GLTFLoader(manager);
    // Embedded blob URLs must use img-src. Safari's ImageBitmapLoader uses fetch.
    loader.register(parser => {
      parser.textureLoader = new TextureLoader(manager);
      return { name: 'TandemImage' };
    });
    const { scene } = await loader.parseAsync(buffer, '');
    if (!current()) return release(scene);
    let next;
    try {
      next = bindModel(scene, id);
    } catch (error) {
      release(scene);
      throw error;
    }
    const previous = this.model;
    this.scene.add(scene);
    this.model = next;
    if (previous) release(previous.root);
  }

  resize(width: number, height: number, docked = false): void {
    if (!this.renderer || width <= 0 || height <= 0) return;
    this.width = width;
    this.height = height;
    this.docked = docked;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5, (docked ? 320 : 640) / Math.max(width, height));
    const w = Math.max(1, Math.floor(width * dpr * this.quality));
    const h = Math.max(1, Math.floor(height * dpr * this.quality));
    const canvas = this.renderer.domElement;
    if (canvas.width !== w || canvas.height !== h) this.renderer.setSize(w, h, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private adapt(now: number) {
    const interval = now - this.lastFrame;
    this.lastFrame = now;
    if (interval > 250 || interval <= 0) return;
    this.elapsed += interval;
    if (++this.frames < 45) return;
    const average = this.elapsed / this.frames;
    this.frames = this.elapsed = 0;
    const quality = average > 20 ? Math.max(.6, this.quality - .15)
      : average < 17.5 ? Math.min(1, this.quality + .05) : this.quality;
    if (quality !== this.quality) {
      this.quality = quality;
      this.resize(this.width, this.height, this.docked);
    }
  }

  render(pose: RigPose): void {
    if (!this.renderer || !this.model || this.lost) return;
    this.adapt(performance.now());
    const { bones, indices, weights } = this.model;
    for (let i = 0; i < bones.length; i++) {
      const { bone, position, rotation, scale } = bones[i];
      const d = pose.bones[i];
      bone.position.set(position.x + d.tx, position.y + d.ty, position.z + d.tz);
      this.delta.setFromEuler(this.rotation.set(d.rx, d.ry, d.rz));
      bone.quaternion.multiplyQuaternions(rotation, this.delta);
      bone.scale.set(scale.x * d.sx, scale.y * d.sy, scale.z * d.sz);
    }
    for (let i = 0; i < indices.length; i++) weights[indices[i]] = pose.morphs[i];
    this.rim.intensity = 2.1 + .68 * pose.voiceGlow;
    this.rim.color.setRGB(.34 + .55 * pose.voiceGlow, .59 + .09 * pose.voiceGlow, 1 - .5 * pose.voiceGlow);
    this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.generation++;
    if (this.model) release(this.model.root);
    this.model = undefined;
    if (this.renderer) {
      const canvas = this.renderer.domElement;
      canvas.removeEventListener('webglcontextlost', this.onLoss);
      canvas.removeEventListener('webglcontextrestored', this.onRestore);
      this.renderer.dispose();
      this.renderer = undefined;
    }
    this.scene.clear();
  }
}
