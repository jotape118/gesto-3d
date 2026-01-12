import { useEffect, useMemo, useRef, useState } from "react";
import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";

type Gesture = "idle" | "rotate" | "pan" | "zoom";

function dist2D(a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

export default function App() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const threeHostRef = useRef<HTMLDivElement | null>(null);

  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);

  const modelRootRef = useRef<THREE.Object3D | null>(null);

  // Cámara orbital propia (sin OrbitControls)
  const orbitRef = useRef({
    target: new THREE.Vector3(0, 0, 0),
    radius: 2.5,
    theta: Math.PI / 4, // yaw
    phi: Math.PI / 3, // pitch
  });

  const prevRef = useRef({
    palmX: 0,
    palmY: 0,
    pinch: 0,
    hasPrev: false,
    gesture: "idle" as Gesture,
  });

  const [status, setStatus] = useState<string>("Inicializando...");
  const [gestureUI, setGestureUI] = useState<Gesture>("idle");

  // Ajustes rápidos
  const settings = useMemo(
    () => ({
      pinchThreshold: 0.055,
      rotateSpeed: 3.2,
      panSpeed: 1.8,
      zoomSpeed: 2.2,
      smoothing: 0.35,
    }),
    []
  );

  // Loader GLTF + Draco (reutilizable)
  const gltfLoaderRef = useRef<GLTFLoader | null>(null);
  const getGLTFLoader = () => {
    if (gltfLoaderRef.current) return gltfLoaderRef.current;

    const draco = new DRACOLoader();
    draco.setDecoderPath("https://www.gstatic.com/draco/v1/decoders/");

    const loader = new GLTFLoader();
    loader.setDRACOLoader(draco);

    gltfLoaderRef.current = loader;
    return loader;
  };

  // Aplica orbit a la cámara
  const applyOrbitToCamera = () => {
    const cam = cameraRef.current;
    if (!cam) return;

    const { target, radius, theta, phi } = orbitRef.current;
    const eps = 0.001;
    const p = clamp(phi, eps, Math.PI - eps);

    const x = target.x + radius * Math.sin(p) * Math.cos(theta);
    const y = target.y + radius * Math.cos(p);
    const z = target.z + radius * Math.sin(p) * Math.sin(theta);

    cam.position.set(x, y, z);
    cam.lookAt(target);
  };

  useEffect(() => {
    let raf = 0;
    let handLandmarker: HandLandmarker | null = null;
    let stream: MediaStream | null = null;
    let disposeThree: null | (() => void) = null;
    let active = true;

    const initThree = () => {
      const host = threeHostRef.current!;
      // Limpia el host (evita duplicados por StrictMode / remount)
      host.innerHTML = "";

      const w = host.clientWidth || 800;
      const h = host.clientHeight || 600;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x0b0f17);

      const camera = new THREE.PerspectiveCamera(55, w / h, 0.01, 500);
      camera.position.set(0, 0.8, 2.5);

      const renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setSize(w, h);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      host.appendChild(renderer.domElement);

      // Luces
      scene.add(new THREE.AmbientLight(0xffffff, 0.6));
      const dir = new THREE.DirectionalLight(0xffffff, 0.9);
      dir.position.set(2, 3, 2);
      scene.add(dir);

      // Helpers visibles (debug)
      const axes = new THREE.AxesHelper(1.5);
      scene.add(axes);

      const grid = new THREE.GridHelper(10, 10, 0x22304a, 0x182235);
      (grid.material as THREE.Material).transparent = true;
      (grid.material as THREE.Material).opacity = 0.35;
      scene.add(grid);

      const testBox = new THREE.Mesh(
        new THREE.BoxGeometry(0.3, 0.3, 0.3),
        new THREE.MeshStandardMaterial()
      );
      testBox.position.set(0, 0.15, 0);
      scene.add(testBox);

      sceneRef.current = scene;
      cameraRef.current = camera;
      rendererRef.current = renderer;

      // Ubica cámara orbit inicial (para ver el origin)
      orbitRef.current.target.set(0, 0, 0);
      orbitRef.current.radius = 2.5;
      orbitRef.current.theta = Math.PI / 4;
      orbitRef.current.phi = Math.PI / 3;
      applyOrbitToCamera();

      const onResize = () => {
        if (!threeHostRef.current || !cameraRef.current || !rendererRef.current) return;
        const ww = threeHostRef.current.clientWidth;
        const hh = threeHostRef.current.clientHeight;
        if (!ww || !hh) return;
        cameraRef.current.aspect = ww / hh;
        cameraRef.current.updateProjectionMatrix();
        rendererRef.current.setSize(ww, hh);
      };
      window.addEventListener("resize", onResize);

      return () => {
        window.removeEventListener("resize", onResize);
        renderer.dispose();
        if (renderer.domElement.parentElement === host) host.removeChild(renderer.domElement);
      };
    };

    const detectGesture = (lm: Array<{ x: number; y: number }>) => {
      const thumbTip = lm[4];
      const indexTip = lm[8];
      const indexPip = lm[6];
      const midTip = lm[12];
      const midPip = lm[10];
      const ringTip = lm[16];
      const ringPip = lm[14];
      const pinkyTip = lm[20];
      const pinkyPip = lm[18];

      const pinch = dist2D(thumbTip, indexTip);

      const indexExt = indexTip.y < indexPip.y;
      const midExt = midTip.y < midPip.y;
      const ringExt = ringTip.y < ringPip.y;
      const pinkyExt = pinkyTip.y < pinkyPip.y;

      const extCount = [indexExt, midExt, ringExt, pinkyExt].filter(Boolean).length;

      if (pinch < settings.pinchThreshold) return { g: "zoom" as Gesture, pinch };
      if (extCount >= 3) return { g: "rotate" as Gesture, pinch };
      if (extCount <= 1) return { g: "pan" as Gesture, pinch };
      return { g: "idle" as Gesture, pinch };
    };

    const initHandLandmarker = async () => {
      const vision = await FilesetResolver.forVisionTasks(
        "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm"
      );

      handLandmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: `${import.meta.env.BASE_URL}hand_landmarker.task`,
        },
        runningMode: "VIDEO",
        numHands: 1,
      });

      return handLandmarker;
    };

    const startCamera = async () => {
      const video = videoRef.current!;
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });

      video.srcObject = stream;

      await new Promise<void>((resolve) => {
        video.onloadedmetadata = () => resolve();
      });

      try {
        await video.play();
      } catch (e: any) {
        // En dev/StrictMode puede dar AbortError; lo ignoramos
        if (e?.name !== "AbortError") throw e;
      }
    };

    const loop = () => {
      const renderer = rendererRef.current;
      const scene = sceneRef.current;
      const cam = cameraRef.current;
      const video = videoRef.current;

      if (!renderer || !scene || !cam) return;

      if (handLandmarker && video && video.readyState >= 2) {
        const nowMs = performance.now();
        const res = handLandmarker.detectForVideo(video, nowMs);

        if (res.landmarks && res.landmarks.length > 0) {
          const lm = res.landmarks[0];

          // Centro palma aproximado
          const palmIdx = [0, 5, 9, 13, 17];
          const palm = palmIdx.reduce(
            (acc, i) => ({ x: acc.x + lm[i].x, y: acc.y + lm[i].y }),
            { x: 0, y: 0 }
          );
          palm.x /= palmIdx.length;
          palm.y /= palmIdx.length;

          const s = settings.smoothing;
          const prev = prevRef.current;

          if (!prev.hasPrev) {
            prev.palmX = palm.x;
            prev.palmY = palm.y;
            prev.pinch = dist2D(lm[4], lm[8]);
            prev.hasPrev = true;
          }

          const palmX = prev.palmX + (palm.x - prev.palmX) * (1 - s);
          const palmY = prev.palmY + (palm.y - prev.palmY) * (1 - s);

          const { g, pinch } = detectGesture(lm);
          setGestureUI(g);

          const dx = palmX - prev.palmX;
          const dy = palmY - prev.palmY;

          if (g === "rotate") {
            orbitRef.current.theta -= dx * settings.rotateSpeed * Math.PI;
            orbitRef.current.phi -= dy * settings.rotateSpeed * Math.PI;
            applyOrbitToCamera();
          } else if (g === "pan") {
            const dir = new THREE.Vector3();
            cam.getWorldDirection(dir);
            const right = new THREE.Vector3().crossVectors(dir, cam.up).normalize();
            const up = new THREE.Vector3().copy(cam.up).normalize();

            const panScale = orbitRef.current.radius * settings.panSpeed;
            orbitRef.current.target.addScaledVector(right, -dx * panScale);
            orbitRef.current.target.addScaledVector(up, dy * panScale);
            applyOrbitToCamera();
          } else if (g === "zoom") {
            const dp = pinch - prev.pinch;
            orbitRef.current.radius *= Math.exp(dp * settings.zoomSpeed);
            orbitRef.current.radius = clamp(orbitRef.current.radius, 0.05, 500);
            applyOrbitToCamera();
          }

          prev.palmX = palmX;
          prev.palmY = palmY;
          prev.pinch = prev.pinch + (pinch - prev.pinch) * (1 - s);
          prev.gesture = g;
        } else {
          prevRef.current.hasPrev = false;
          setGestureUI("idle");
        }
      }

      renderer.render(scene, cam);
      raf = requestAnimationFrame(loop);
    };

    (async () => {
      try {
        setStatus("Inicializando Three.js...");
        disposeThree = initThree();

        // 🔥 Render inmediato (verás grid/ejes/cubo aunque no haya modelo ni mediapipe)
        loop();

        setStatus("Encendiendo cámara (permiso del navegador)...");
        await startCamera();
        if (!active) return;

        setStatus("Cargando MediaPipe HandLandmarker...");
        await initHandLandmarker();
        if (!active) return;

        setStatus("Listo. Carga un .glb local y usa gestos ✋");
      } catch (e) {
        console.error(e);
        setStatus("Error inicializando. Revisa consola y permisos de cámara.");
      }
    })();

    return () => {
      active = false;
      cancelAnimationFrame(raf);
      if (disposeThree) disposeThree();
      if (stream) stream.getTracks().forEach((t) => t.stop());
      handLandmarker?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPickModel = async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".glb")) {
      alert("Para este MVP usa .glb (un solo archivo con texturas embebidas).");
      return;
    }

    const url = URL.createObjectURL(file);
    try {
      setStatus("Cargando modelo 3D...");

      const scene = sceneRef.current;
      if (!scene) return;

      const loader = getGLTFLoader();
      const gltf = await loader.loadAsync(url);

      // limpiar anterior
      if (modelRootRef.current) scene.remove(modelRootRef.current);

      const root = gltf.scene;
      root.updateMatrixWorld(true);
      scene.add(root);
      modelRootRef.current = root;

      // Fit cámara
      const box = new THREE.Box3().setFromObject(root);
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);

      orbitRef.current.target.copy(center);
      orbitRef.current.radius = Math.max(size.x, size.y, size.z) * 1.4 || 2.5;
      orbitRef.current.theta = Math.PI / 4;
      orbitRef.current.phi = Math.PI / 3;

      applyOrbitToCamera();
      setStatus("Modelo cargado ✅ (no se subió a ningún servidor)");
    } catch (e) {
      console.error(e);
      setStatus("Error cargando el .glb. Revisa consola (posible Draco/texturas).");
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  return (
    <div style={{ height: "100vh", display: "grid", gridTemplateColumns: "360px 1fr" }}>
      <div style={{ padding: 16, borderRight: "1px solid #1b2434", overflow: "auto" }}>
        <h2 style={{ margin: "0 0 8px 0" }}>Reconocimiento de gestos → 3D</h2>
        <div style={{ opacity: 0.85, marginBottom: 12 }}>{status}</div>

        <label style={{ display: "block", marginBottom: 10 }}>
          <div style={{ marginBottom: 6 }}>Cargar modelo (.glb) desde tu PC</div>
          <input
            type="file"
            accept=".glb"
            onChange={(e) => onPickModel(e.target.files?.[0] ?? null)}
          />
        </label>

        <div style={{ margin: "12px 0", padding: 10, background: "#0f1626", borderRadius: 10 }}>
          <div>
            <b>Gesto detectado:</b> {gestureUI}
          </div>
          <div style={{ opacity: 0.8, marginTop: 6 }}>
            • Mano abierta → rotar
            <br />
            • Puño → pan
            <br />
            • Pinch (pulgar+índice) → zoom
          </div>
        </div>

        <div style={{ fontSize: 12, opacity: 0.75 }}>
          Nota: la cámara solo funciona en <b>localhost</b> o <b>https</b>.
        </div>

        {/* Cámara visible */}
        <video
          ref={videoRef}
          muted
          autoPlay
          playsInline
          style={{
            width: "100%",
            borderRadius: 10,
            background: "#000",
            marginTop: 12,
          }}
        />
      </div>

      <div
        ref={threeHostRef}
        style={{ position: "relative", width: "100%", height: "100%", minHeight: 0 }}
      />
    </div>
  );
}
