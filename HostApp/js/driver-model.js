import * as THREE from "three";

// Procedural, locally generated study mannequin. Dimensions are illustrative
// scene units, not subject measurements. Only the cervical chain is IMU-driven.
const UP = new THREE.Vector3(0, 1, 0);
const V = (x, y, z) => new THREE.Vector3(x, y, z);

function ellipsoid(parent, position, scale, material, segments = 24) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, segments, 16), material);
  mesh.position.copy(position); mesh.scale.copy(scale);
  parent.add(mesh);
  return mesh;
}

// Elliptical cross sections produce a continuous shoulder/waist/chest contour.
function loft(profile, material, segments = 36) {
  const positions = [], indices = [];
  profile.forEach(([height, width, depth, offsetZ = 0]) => {
    for (let column = 0; column <= segments; column += 1) {
      const angle = column / segments * Math.PI * 2;
      positions.push(Math.cos(angle) * width, height, Math.sin(angle) * depth + offsetZ);
    }
  });
  for (let row = 0; row < profile.length - 1; row += 1) {
    for (let column = 0; column < segments; column += 1) {
      const a = row * (segments + 1) + column, b = a + segments + 1;
      indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices); geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, material);
}

function limb(parent, start, end, radiusStart, radiusEnd, material) {
  const length = start.distanceTo(end);
  const shape = new THREE.Mesh(new THREE.CylinderGeometry(radiusEnd, radiusStart, length, 20, 1), material);
  shape.position.copy(start).add(end).multiplyScalar(0.5);
  shape.quaternion.setFromUnitVectors(UP, end.clone().sub(start).normalize());
  parent.add(shape);
  ellipsoid(parent, start, V(radiusStart, radiusStart * 1.15, radiusStart), material);
  ellipsoid(parent, end, V(radiusEnd, radiusEnd * 1.1, radiusEnd), material);
}

function roundedPanel(size, radius, material) {
  const [width, height, depth] = size;
  const halfW = width / 2 - radius, halfH = height / 2 - radius;
  const shape = new THREE.Shape();
  shape.moveTo(-halfW, -height / 2); shape.lineTo(halfW, -height / 2);
  shape.quadraticCurveTo(width / 2, -height / 2, width / 2, -halfH);
  shape.lineTo(width / 2, halfH); shape.quadraticCurveTo(width / 2, height / 2, halfW, height / 2);
  shape.lineTo(-halfW, height / 2); shape.quadraticCurveTo(-width / 2, height / 2, -width / 2, halfH);
  shape.lineTo(-width / 2, -halfH); shape.quadraticCurveTo(-width / 2, -height / 2, -halfW, -height / 2);
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: depth - radius, bevelEnabled: true, bevelSegments: 4, steps: 1, bevelSize: radius / 2, bevelThickness: radius / 2, curveSegments: 12 });
  geometry.translate(0, 0, -depth / 2);
  return new THREE.Mesh(geometry, material);
}

function curveLine(parent, points, color, opacity = 1, radius = 0.008) {
  const curve = new THREE.CatmullRomCurve3(points);
  const mesh = new THREE.Mesh(new THREE.TubeGeometry(curve, 32, radius, 6, false), new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false }));
  parent.add(mesh);
}

// Collapse static anatomy into one draw per material. The complete mannequin
// retains its contours without hundreds of per-finger/per-joint draw calls.
function mergeStaticMeshes(group) {
  group.updateMatrixWorld(true);
  const batches = new Map();
  group.traverse((part) => {
    if (!part.isMesh) return;
    const source = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
    source.applyMatrix4(part.matrixWorld);
    const key = part.material.uuid;
    if (!batches.has(key)) batches.set(key, { material: part.material, geometries: [] });
    batches.get(key).geometries.push(source);
  });
  group.clear();
  for (const { material, geometries } of batches.values()) {
    const length = geometries.reduce((sum, geometry) => sum + geometry.attributes.position.array.length, 0);
    const positions = new Float32Array(length), normals = new Float32Array(length);
    let offset = 0;
    for (const geometry of geometries) {
      positions.set(geometry.attributes.position.array, offset); normals.set(geometry.attributes.normal.array, offset);
      offset += geometry.attributes.position.array.length; geometry.dispose();
    }
    const combined = new THREE.BufferGeometry();
    combined.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    combined.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    group.add(new THREE.Mesh(combined, material));
  }
}

// Cross sections perpendicular to a curved centre line shape a continuous sleeve or trouser leg.
function garment(parent, stations, material, crossSectionAxis = V(0,0,1)) {
  const path = new THREE.CatmullRomCurve3(stations.map(s => s[0]));
  const vertices = [], indices = [], count = stations.length - 1;
  const rows = count * 4, cols = 24;
  const side = crossSectionAxis.clone();
  let previousTangent = path.getTangent(0).normalize();
  side.addScaledVector(previousTangent,-side.dot(previousTangent)).normalize();
  const transport = new THREE.Quaternion();
  for (let row = 0; row <= rows; row++) {
    const t = row / rows, centre = path.getPoint(t), tangent = path.getTangent(t).normalize();
    side.applyQuaternion(transport.setFromUnitVectors(previousTangent,tangent));
    previousTangent = tangent;
    const normal = tangent.clone().cross(side);
    const i = Math.min(count-1, Math.floor(t*count)), blend = t*count-i;
    const width = THREE.MathUtils.lerp(stations[i][1],stations[i+1][1],blend);
    const depth = THREE.MathUtils.lerp(stations[i][2],stations[i+1][2],blend);
    for (let j = 0; j < cols; j++) {
      const a = 2*Math.PI*j/cols;
      const point = centre.clone().addScaledVector(side,width*Math.cos(a)).addScaledVector(normal,depth*Math.sin(a));
      vertices.push(point.x,point.y,point.z);
      if (row < rows) {
        const k = row*cols+j, next = row*cols+(j+1)%cols;
        indices.push(k,next,k+cols,next,next+cols,k+cols);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position",new THREE.Float32BufferAttribute(vertices,3));
  geo.setIndex(indices); geo.computeVertexNormals(); parent.add(new THREE.Mesh(geo,material));
}

function makeHand(parent, forearm, wrist, side, material) {
  const hand = new THREE.Group();
  const point = (x, y, z) => V(side * x, y, z);
  // The palm rests on the driver's side of the rim. The four fingers
  // wrap around the outer edge while the thumb grips the inside.
  // The first skin ring is under the cuff. Use one surface from there
  // through the narrow wrist and broad palm to avoid overlapping bulges.
  const forearmAxis = wrist.clone().sub(forearm).normalize();
  garment(hand, [
    [wrist.clone().addScaledVector(forearmAxis, -.055), .073, .070],
    [wrist, .069, .065],
    [wrist.clone().addScaledVector(forearmAxis, .046), .066, .061],
    [point(.650, 3.196, 2.228), .078, .082],
    [point(.674, 3.204, 2.271), .091, .110],
    [point(.683, 3.205, 2.303), .070, .101],
    [point(.686, 3.205, 2.320), 0, 0],
  ], material, V(1,0,0));
  for (const [height, outer, reach] of [
    [3.287, .748, .618], [3.234, .750, .605],
    [3.182, .744, .614], [3.132, .735, .637]
  ]) {
    const knuckle = point(outer - .027, height, 2.274);
    const bend = point(outer, height + .006, 2.375);
    const wrap = point(outer - .034, height + .009, 2.428);
    const tip = point(reach, height + .006, 2.407);
    limb(hand, knuckle, bend, .028, .025, material);
    limb(hand, bend, wrap, .025, .021, material);
    limb(hand, wrap, tip, .021, .018, material);
  }
  const thumbBase = point(.613, 3.240, 2.272);
  const thumbJoint = point(.561, 3.316, 2.315);
  limb(hand, thumbBase, thumbJoint, .042, .030, material);
  limb(hand, thumbJoint, point(.589, 3.354, 2.355), .030, .023, material);
  parent.add(hand);
}

function makeHead(material) {
  const group = new THREE.Group();
  const skull = loft([
    [0.075, 0.13, 0.15, 0.085], [0.12, 0.19, 0.215, 0.09], [0.18, 0.25, 0.26, 0.075], [0.26, 0.31, 0.30, 0.05],
    [0.38, 0.36, 0.34, 0.02], [0.53, 0.38, 0.37, 0], [0.68, 0.36, 0.36, -0.02],
    [0.80, 0.31, 0.31, -0.03], [0.89, 0.23, 0.23, -0.03], [0.94, 0.10, 0.10, -0.03], [0.95, 0, 0, -0.03],
  ], material);
  group.add(skull);
  // Restrained facial landmarks keep the mannequin readable in profile.
  group.add(loft([[.36,.044,.035,.355],[.39,.061,.053,.376],[.42,.055,.056,.379],
    [.47,.037,.039,.357],[.54,.024,.022,.345]], material, 24));
  for (const side of [-1, 1]) ellipsoid(group, V(side * 0.367, 0.43, -0.005), V(0.055, 0.108, 0.075), material);
  const detail = new THREE.MeshStandardMaterial({ color: 0x433b39, roughness: 0.8 });
  const sclera = new THREE.MeshStandardMaterial({color:0xe9d8c9,roughness:.65});
  for (const side of [-1, 1]) {
    ellipsoid(group, V(side*.143,.549,.339),V(.072,.022,.016),sclera);
    ellipsoid(group, V(side * 0.145, 0.551, 0.353), V(0.021, 0.018, 0.010), detail);
    curveLine(group, [V(side * 0.07, 0.595, 0.331), V(side * 0.14, 0.61, 0.333), V(side * 0.22, 0.594, 0.309)], 0x594640, 0.8, 0.009);
  }
  curveLine(group, [V(-0.095, 0.279, 0.338), V(0, 0.271, 0.357), V(0.095, 0.279, 0.338)], 0x594640, 0.8, 0.006);
  // The cap follows a higher hairline above the brow and drops at the nape.
  const hair = new THREE.MeshStandardMaterial({ color: 0x302b29, roughness: .94, side: THREE.DoubleSide });
  const cap = new THREE.PlaneGeometry(1,1,56,22);
  const pos = cap.attributes.position;
  const profile = [[.36,.36,.34,.02],[.53,.38,.37,0],[.68,.36,.36,-.02],[.80,.31,.31,-.03],
    [.89,.23,.23,-.03],[.94,.10,.10,-.03],[.95,0,0,-.03]];
  for (let row=0; row<=22; row++) {
    for (let col=0; col<=56; col++) {
      const a = col/56*Math.PI*2, t=row/22;
      const hairline = .53 + .15*Math.sin(a) + .014*Math.sin(3*a);
      const y = THREE.MathUtils.lerp(hairline,.95,t);
      const k = Math.max(1,profile.findIndex(point=>point[0]>=y-1e-9));
      const [lo,hi] = [profile[k-1],profile[k]];
      const u = (y-lo[0])/(hi[0]-lo[0]);
      const extent = 1.075 + .015*Math.cos(a+2*t);
      pos.setXYZ(row*57+col, THREE.MathUtils.lerp(lo[1],hi[1],u)*extent*Math.cos(a),
        y+.018*t, THREE.MathUtils.lerp(lo[3],hi[3],u)+THREE.MathUtils.lerp(lo[2],hi[2],u)*extent*Math.sin(a));
    }
  }
  cap.computeVertexNormals(); group.add(new THREE.Mesh(cap,hair));
  for (const side of [-1, 1]) {
    ellipsoid(group, V(side*.38,.445,.005), V(.047,.074,.042), new THREE.MeshStandardMaterial({color:0xab7867, roughness:.85}));
    curveLine(group, [V(side*.08,.55,.352),V(side*.145,.57,.351),V(side*.20,.55,.322)], 0x59453d, .9, .006);
  }
  return group;
}

export function createDriver() {
  const body = new THREE.Group(); body.name = "driver-body";
  const shell = new THREE.MeshPhysicalMaterial({ color: 0x225866, roughness: 0.91, metalness: 0, clearcoat: 0, transparent: true, opacity: 0.28, depthWrite: false });
  const limbs = new THREE.MeshPhysicalMaterial({ color: 0x324b5c, roughness: 0.95, clearcoat: 0, transparent: true, opacity: 0.68, depthWrite: false });
  const headMaterial = new THREE.MeshStandardMaterial({ color: 0xc69883, roughness: 0.56, metalness: 0.04 });
  const torso = loft([
    [1.62, 0.36, 0.29], [1.80, 0.57, 0.35], [2.02, 0.58, 0.34], [2.24, 0.49, 0.30],
    [2.51, 0.48, 0.29, -0.02], [2.81, 0.57, 0.34, -0.03], [3.12, 0.69, 0.39, -0.02],
    [3.44, 0.75, 0.38, -0.01], [3.66, 0.78, 0.33], [3.81, 0.70, 0.28], [3.87, 0.58, 0.25],
    [3.925, 0.45, 0.22], [3.98, 0.33, 0.195], [4.04, 0.245, 0.176],
  ], shell);
  body.add(torso);
  const trim = new THREE.MeshStandardMaterial({color:0x173b42, roughness:.9, transparent:true, opacity:.85});
  const collar = loft([[3.91,.405,.255],[3.98,.33,.25],[4.065,.256,.234]], trim);
  body.add(collar);
  curveLine(body, [V(0,3.96,.20),V(0,3.76,.294),V(0,3.51,.37),V(0,3.32,.37)], 0x96a7a3,.85,.008);
  ellipsoid(body, V(0,3.71,.314), V(.021,.047,.014), trim);
  for (const side of [-1,1]) {
    curveLine(body, [V(side*.26,3.995,.105),V(side*.41,3.88,.183),V(side*.70,3.77,.14)], 0xb8c7bf,.65,.009);
    curveLine(body, [V(side*.68,3.65,.18),V(side*.60,3.52,.24),V(side*.53,3.36,.26)], 0x6a9998,.75,.007);
  }
  ellipsoid(body, V(0, 1.83, 0.03), V(0.64, 0.42, 0.39), limbs);
  for (const side of [-1, 1]) {
    const shoulder = V(side * 0.76, 3.70, 0), elbow = V(side * .98, 2.90, 1.02), wrist = V(side * 0.61, 3.18, 2.13);
    const along = (a,b,t) => a.clone().lerp(b,t);
    garment(body, [[V(side*.44,3.61,0),.10,.12],[shoulder,.219,.226],
      [along(shoulder,elbow,.42),.205,.222],[along(shoulder,elbow,.84),.161,.181],
      [elbow,.167,.17],[along(elbow,wrist,.22),.164,.169],
      [along(elbow,wrist,.71),.132,.141],[along(elbow,wrist,.93),.100,.102],
      [wrist,.086,.090]],shell);
    makeHand(body, elbow, wrist, side, headMaterial);
    const hip = V(side*.34,1.73,.02), knee=V(side*.48,1.64,1.59), ankle=V(side*.48,.33,1.97);
    garment(body, [[hip,.36,.32],[along(hip,knee,.24),.325,.305],[along(hip,knee,.72),.244,.25],
      [knee,.222,.227],[along(knee,ankle,.24),.197,.211],[along(knee,ankle,.49),.187,.206],
      [along(knee,ankle,.87),.134,.146],[ankle,.135,.143]],limbs);
    const shoe = new THREE.MeshStandardMaterial({color:0x293638,roughness:.82});
    ellipsoid(body,V(side*.48,.198,2.15),V(.165,.143,.34),shoe);
    ellipsoid(body,V(side*.48,.11,2.17),V(.172,.055,.35),trim);
    curveLine(body, [V(side * 0.18, 3.92, 0.16), V(side * 0.40, 3.85, 0.23), V(side * 0.68, 3.74, 0.20)], 0x6d94af, 0.38, 0.01);
  }
  const head = makeHead(headMaterial); head.name = "driver-head";
  mergeStaticMeshes(body); mergeStaticMeshes(head);
  return {
    body, head,
    setGhost(ghost) {
      shell.opacity = ghost ? 0.28 : 0.98;
      trim.opacity = ghost ? .40 : .95;
      limbs.opacity = ghost ? 0.68 : 1;
      for (const mat of [shell,limbs,trim]) {
        mat.transparent = ghost;
        mat.depthWrite = !ghost;
        mat.needsUpdate = true;
      }
    },
  };
}

export function createCockpit() {
  const group = new THREE.Group(); group.name = "cockpit";
  const seat = new THREE.Group(); seat.name = "seat-context"; group.add(seat);
  const fabric = new THREE.MeshStandardMaterial({ color: 0x678397, roughness: 0.9, transparent: true, opacity: 0.065, depthWrite: false });
  const border = new THREE.LineBasicMaterial({ color: 0x8199aa, transparent: true, opacity: 0.20, depthWrite: false });
  const seatPiece = (size, position, rotationX = 0) => {
    const panel = roundedPanel(size, 0.12, fabric);
    panel.position.copy(position); panel.rotation.x = rotationX; seat.add(panel);
    // Sparse silhouette; no wire grid over the subject or the cervical data.
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(panel.geometry, 42), border);
    edges.position.copy(panel.position); edges.rotation.copy(panel.rotation); seat.add(edges);
    return panel;
  };
  seatPiece([2.03, 2.82, 0.24], V(0, 2.93, -0.56), -0.07);
  seatPiece([1.93, 0.28, 2.15], V(0, 1.38, 0.44));
  seatPiece([1.04, 0.71, 0.23], V(0, 4.77, -0.47));
  for (const side of [-1, 1]) {
    seatPiece([0.24, 2.25, 0.27], V(side * 0.95, 2.87, -0.33), -0.07);
    const rail = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.06, 1.6), fabric); rail.position.set(side * 0.70, 0.22, 0.40); seat.add(rail);
  }
  const controls = new THREE.MeshStandardMaterial({ color: 0x8b9eac, roughness: 0.42, metalness: 0.25, transparent: true, opacity: 0.68, depthWrite: false });
  const wheel = new THREE.Group(); wheel.position.set(0, 3.24, 2.36); wheel.rotation.x = -0.22;
  wheel.add(new THREE.Mesh(new THREE.TorusGeometry(0.68, 0.055, 14, 72), controls));
  const hub = roundedPanel([0.38, 0.24, 0.12], 0.055, controls); wheel.add(hub);
  for (const angle of [Math.PI / 6, Math.PI * 5 / 6, -Math.PI / 2]) {
    limb(wheel, V(Math.cos(angle) * 0.16, Math.sin(angle) * 0.16, 0), V(Math.cos(angle) * 0.62, Math.sin(angle) * 0.62, 0), 0.018, 0.023, controls);
  }
  group.add(wheel);
  for (const side of [-1, 1]) {
    const pedal = roundedPanel([0.23, 0.32, 0.06], 0.04, controls); pedal.position.set(side * 0.48, 0.13, 2.48); pedal.rotation.x = -1.08; group.add(pedal);
  }
  return {
    group,
    setGhost(ghost) { fabric.opacity = ghost ? 0.065 : 0.76; border.opacity = ghost ? 0.20 : 0.40; },
  };
}

export function createVertebra(radius, material) {
  const vertebra = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius * 1.08, radius * 0.48, 28), material);
  body.scale.z = 0.76; body.position.z = 0.045; vertebra.add(body);
  const arch = new THREE.Mesh(new THREE.TorusGeometry(radius * 0.69, radius * 0.16, 8, 22, Math.PI * 1.6), material);
  arch.rotation.x = Math.PI / 2; arch.rotation.z = Math.PI * 0.2; arch.position.z = -radius * 0.44; vertebra.add(arch);
  ellipsoid(vertebra, V(0, -0.012, -radius * 1.08), V(radius * 0.17, radius * 0.20, radius * 0.62), material, 16);
  for (const side of [-1, 1]) ellipsoid(vertebra, V(side * radius * 1.05, 0, -radius * 0.2), V(radius * 0.5, radius * 0.15, radius * 0.22), material, 16);
  return vertebra;
}

export function addGround(scene) {
  const canvas = document.createElement("canvas"); canvas.width = 128; canvas.height = 128;
  const ctx = canvas.getContext("2d"), gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, "rgba(67,100,124,.16)"); gradient.addColorStop(1, "rgba(67,100,124,0)");
  ctx.fillStyle = gradient; ctx.fillRect(0, 0, 128, 128);
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(5.5, 5.5), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2; shadow.position.set(0, 0.01, 0.7); scene.add(shadow);
  const grid = new THREE.GridHelper(12, 24, 0xc4d2dd, 0xe1e8ee); grid.material.transparent = true; grid.material.opacity = 0.48; scene.add(grid);
}
