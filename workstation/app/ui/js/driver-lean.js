import * as THREE from "three";

const MAX_LEAN = THREE.MathUtils.degToRad(24);
const PIVOT_HEIGHT = 2.85;
const PIVOT_DEPTH = -.13;
const AXIS = new THREE.Vector3(1, 0, 0);

export function driverLeanAmount(cervicalBase) {
  const {w, x, y, z} = cervicalBase;
  // Scene rotations are vertical turn, forward bend, then side bend.
  // The YZ entry isolates forward bend without folding in side bend.
  const pitch = Math.asin(THREE.MathUtils.clamp(2 * (w * x - y * z), -1, 1));
  return THREE.MathUtils.clamp(pitch / MAX_LEAN, 0, 1);
}

export function leanWeight(y, z) {
  const back = THREE.MathUtils.smoothstep(y, 2.72, 3.86);
  const reach = 1 - THREE.MathUtils.smoothstep(z, .50, 2.02);
  return back * reach;
}

export function leanPoint(point, amount, target) {
  const height = point.y - PIVOT_HEIGHT;
  const depth = point.z - PIVOT_DEPTH;
  const weight = amount * leanWeight(point.y, point.z);
  return target.set(point.x,
    point.y + weight * (height * (Math.cos(MAX_LEAN) - 1) - depth * Math.sin(MAX_LEAN)),
    point.z + weight * (height * Math.sin(MAX_LEAN) + depth * (Math.cos(MAX_LEAN) - 1)));
}

// GPU morphing keeps the opaque model and its x-ray mask on the same mesh.
export function addDriverLean(body) {
  const point = new THREE.Vector3(), target = new THREE.Vector3();
  for (const mesh of body.children) {
    const {geometry} = mesh;
    const {position, normal} = geometry.attributes;
    if (!mesh.isMesh) continue;
    const positions = new Float32Array(position.array.length);
    const normals = new Float32Array(normal.array.length);
    for (let i = 0; i < position.count; i++) {
      point.fromBufferAttribute(position, i);
      leanPoint(point, 1, target).toArray(positions, i * 3);
      const rotation = MAX_LEAN * leanWeight(point.y, point.z);
      target.fromBufferAttribute(normal, i).applyAxisAngle(AXIS, rotation).toArray(normals, i * 3);
    }
    geometry.morphAttributes.position = [new THREE.BufferAttribute(positions, 3)];
    geometry.morphAttributes.normal = [new THREE.BufferAttribute(normals, 3)];
    mesh.updateMorphTargets();
  }
}
