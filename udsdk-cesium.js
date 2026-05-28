/*!
 * udsdk-cesium v1.0.0 — drop-in loader that bridges Nuclideon udSDK into a
 * CesiumJS Viewer. Pinned to udSDK 2.6.1; bump SDK_VERSION below and cut
 * a new wrapper release to upgrade.
 *
 * Usage:
 *   <script src="https://cesium.com/downloads/cesiumjs/releases/1.141/Build/Cesium/Cesium.js"></script>
 *   <link href="https://cesium.com/downloads/cesiumjs/releases/1.141/Build/Cesium/Widgets/widgets.css" rel="stylesheet" />
 *   <script src="https://nuclideon.com/cdn/integrations/cesium/1.0.0/udsdk-cesium.js"></script>
 *   <div id="cesiumContainer" style="width:100%;height:100vh"></div>
 *   <script>
 *     var viewer = new Cesium.Viewer("cesiumContainer", { ... });
 *     udSDKCesium.attach(viewer, {
 *       clientName: "Acme Portal",
 *       models: ["https://my-bucket.s3.amazonaws.com/site.uds"],
 *     });
 *   </script>
 *
 * Requirements:
 *   - CesiumJS must be on the page as the `Cesium` global (UMD build).
 *     Tested against 1.141; uses WebGL2-only paths (GLSL 3.00 ES).
 *   - HOST PAGE MUST BE CROSS-ORIGIN ISOLATED. udSDK is a threaded
 *     emscripten build and needs SharedArrayBuffer. Set these response
 *     headers on the page serving your HTML:
 *       Cross-Origin-Opener-Policy: same-origin
 *       Cross-Origin-Embedder-Policy: require-corp    (or credentialless)
 *     Verify at runtime: window.crossOriginIsolated === true
 *   - The wrapper fetches `udSDKjs.js`, `udSDKjs.wasm`, and `easyudSDKjs.js`
 *     from the SDK CDN base hardcoded at build time (see SDK_BASE below).
 *     Pass `opts.baseUrl` at runtime to point at a different SDK build.
 *   - CDN must send Access-Control-Allow-Origin: * and Content-Type:
 *     application/wasm on the .wasm file. If the host page uses
 *     COEP: require-corp, the CDN must ALSO send
 *     Cross-Origin-Resource-Policy: cross-origin on these files.
 *   - The customer's page CSP must permit 'wasm-unsafe-eval' and
 *     connect-src for this CDN + udCloud + any .uds hosts. If CSP is
 *     tight, also allow blob: in script-src (we load the emscripten
 *     glue via a Blob URL to satisfy same-origin Worker construction).
 *   - Customer's .uds hosts must send CORS headers for the page origin,
 *     and CORP: cross-origin under COEP: require-corp.
 *
 * Single-instance: the emscripten Module is global, so only one
 * `attach()` per page is supported. Subsequent calls reuse the boot.
 */
(function () {
  "use strict";

  if (typeof window === "undefined") return;
  if (window.udSDKCesium) return; // idempotent

  // udSDK CDN base, pinned at build time. The wrapper release is decoupled
  // from the SDK release — to upgrade to a newer SDK, bump SDK_VERSION here
  // and publish a new wrapper version. Override at runtime via opts.baseUrl
  // (e.g. for staging or self-hosted mirrors).
  var SDK_VERSION = "2.6.1";
  var SDK_BASE = "https://nuclideon.com/cdn/udsdk/" + SDK_VERSION + "/js/";

  // ---- small helpers -----------------------------------------------------

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.async = false; // preserve insertion order across sibling adds
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error("udsdk-cesium: failed to load " + src)); };
      document.head.appendChild(s);
    });
  }

  // Fetch a cross-origin script and return a same-origin Blob URL for it.
  // Needed because emscripten's pthread pool spawns workers via
  // `new Worker(scriptUrl)`, and the Worker constructor refuses cross-origin
  // URLs regardless of CORS. Loading the glue from a Blob URL gives it a
  // same-origin script URL that workers can be constructed from.
  function fetchAsBlobUrl(url) {
    return fetch(url, { credentials: "omit" }).then(function (r) {
      if (!r.ok) {
        throw new Error(
          "udsdk-cesium: failed to fetch " + url + " (" + r.status + "). " +
          "Ensure the CDN sends Access-Control-Allow-Origin and, if the page " +
          "is COEP:require-corp, Cross-Origin-Resource-Policy: cross-origin."
        );
      }
      return r.text();
    }).then(function (text) {
      return URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    });
  }

  function resolveBase(opts) {
    var base = (opts && opts.baseUrl) || SDK_BASE;
    return base.slice(-1) === "/" ? base : base + "/";
  }

  // ---- udSDK bootstrap (single-instance; emscripten Module is global) ----

  var bootPromise = null;
  var bootBase = null;

  function bootUdSDK(baseUrl, onStatus) {
    if (bootPromise) {
      if (bootBase && baseUrl !== bootBase) {
        console.warn(
          "udsdk-cesium: bootUdSDK called with a different baseUrl (" +
          baseUrl + ") than the first call (" + bootBase + "). The first wins."
        );
      }
      return bootPromise;
    }
    bootBase = baseUrl;

    bootPromise = new Promise(function (resolve, reject) {
      if (typeof window.crossOriginIsolated !== "undefined" && !window.crossOriginIsolated) {
        reject(new Error(
          "udsdk-cesium: host page is not cross-origin isolated. udSDK is a " +
          "threaded build and requires SharedArrayBuffer. Serve the page with:\n" +
          "  Cross-Origin-Opener-Policy: same-origin\n" +
          "  Cross-Origin-Embedder-Policy: require-corp   (or credentialless)\n" +
          "Verify with: window.crossOriginIsolated === true"
        ));
        return;
      }

      var existing = window.Module || {};
      var userPostRun = [].concat(existing.postRun || []);

      window.Module = Object.assign(existing, {
        noExitRuntime: true,
        locateFile: function (path) {
          // emscripten asks where the .wasm (and any other sidecar) lives
          return new URL(path, baseUrl).href;
        },
        preRun: [].concat(existing.preRun || []),
        postRun: userPostRun.concat([function () {
          try {
            if (typeof udSDKJS_RegisterShared !== "function") {
              reject(new Error(
                "udsdk-cesium: easyudSDKjs did not load before the wasm runtime started. " +
                "This likely means easyudSDKjs.js is missing from the CDN."
              ));
              return;
            }
            udSDKJS_RegisterShared();
            resolve();
          } catch (e) { reject(e); }
        }]),
        setStatus: function (text) {
          if (typeof onStatus === "function") {
            try { onStatus(text); } catch (_) { /* swallow */ }
          }
        },
        totalDependencies: 0,
        monitorRunDependencies: function (left) {
          this.totalDependencies = Math.max(this.totalDependencies, left);
        },
      });

      // Pre-fetch udSDKjs.js as a Blob URL so emscripten's pthread pool can
      // spawn workers from a same-origin URL (the Worker constructor refuses
      // cross-origin script URLs). Setting mainScriptUrlOrBlob tells the
      // pthread allocator to use our Blob URL instead of _scriptName.
      // easyudSDKjs.js stays a regular cross-origin classic <script> — it
      // doesn't spawn workers.
      fetchAsBlobUrl(baseUrl + "udSDKjs.js").then(function (blobUrl) {
        window.Module.mainScriptUrlOrBlob = blobUrl;
        return loadScript(baseUrl + "easyudSDKjs.js")
          .then(function () { return loadScript(blobUrl); });
      }).catch(reject);
    });

    return bootPromise;
  }

  // ---- Primitive factory -------------------------------------------------
  //
  // Returns a Cesium-compatible primitive (object with update/isDestroyed/
  // destroy/show). The primitive owns the colour + depth textures, runs the
  // udSDK render every frame, copies the buffers into the GL textures, and
  // submits a screen-space DrawCommand that composites them onto the scene
  // using czm_writeLogDepth so geometry/terrain depth interleaves correctly.
  //
  // `isReady` is a callback returning true once sign-in is complete.

  function createUdSDKPrimitive(viewer, isReady) {
    var Cesium = window.Cesium;

    var colourTextureGL = null;
    var udTextureDepth = null;
    var prevWidth = 16;
    var prevHeight = 16;
    var command = null;

    // -- shaders (GLSL 3.00 ES; Cesium prepends #version 300 es on WebGL2
    // and demodernizes to GLSL 1.00 for WebGL1 fallback) --

    var vertexShader =
      "in vec2 position;\n" +
      "in vec2 st;\n" +
      "in float batchId;\n" +
      "out vec2 v_st;\n" +
      "void main() {\n" +
      "  v_st = st;\n" +
      "  gl_Position = vec4(position, 1.0, 1.0);\n" +
      "}\n";

    // The udSDK depth buffer ships as raw IEEE-754 little-endian float32
    // bytes. We upload as RGBA8 (4 bytes per pixel == 1 float per pixel)
    // and decode in the shader, which avoids needing R32F renderable-
    // texture support on the Cesium side.
    var fragmentShader =
      "in vec2 v_st;\n" +
      "uniform sampler2D udImage;\n" +
      "uniform sampler2D udDepth;\n" +
      "\n" +
      "ivec4 floatsToBytes(vec4 inputFloats, bool littleEndian) {\n" +
      "  ivec4 bytes = ivec4(inputFloats * 255.0);\n" +
      "  return (littleEndian ? bytes.abgr : bytes);\n" +
      "}\n" +
      "void bytesToBits(const in ivec4 bytes, out bool bits[32]) {\n" +
      "  for (int channelIndex = 0; channelIndex < 4; ++channelIndex) {\n" +
      "    float acc = float(bytes[channelIndex]);\n" +
      "    for (int indexInByte = 7; indexInByte >= 0; --indexInByte) {\n" +
      "      float powerOfTwo = exp2(float(indexInByte));\n" +
      "      bool bit = acc >= powerOfTwo;\n" +
      "      bits[channelIndex * 8 + (7 - indexInByte)] = bit;\n" +
      "      acc = mod(acc, powerOfTwo);\n" +
      "    }\n" +
      "  }\n" +
      "}\n" +
      "float getExponent(bool bits[32]) {\n" +
      "  const int startIndex = 1;\n" +
      "  const int bitStringLength = 8;\n" +
      "  const int endBeforeIndex = startIndex + bitStringLength;\n" +
      "  float acc = 0.0;\n" +
      "  int pow2 = bitStringLength - 1;\n" +
      "  for (int bitIndex = startIndex; bitIndex < endBeforeIndex; ++bitIndex) {\n" +
      "    acc += float(bits[bitIndex]) * exp2(float(pow2--));\n" +
      "  }\n" +
      "  return acc;\n" +
      "}\n" +
      "float getMantissa(bool bits[32], bool subnormal) {\n" +
      "  const int startIndex = 9;\n" +
      "  const int bitStringLength = 23;\n" +
      "  const int endBeforeIndex = startIndex + bitStringLength;\n" +
      "  float acc = float(!subnormal) * exp2(float(bitStringLength));\n" +
      "  int pow2 = bitStringLength - 1;\n" +
      "  for (int bitIndex = startIndex; bitIndex < endBeforeIndex; ++bitIndex) {\n" +
      "    acc += float(bits[bitIndex]) * exp2(float(pow2--));\n" +
      "  }\n" +
      "  return acc;\n" +
      "}\n" +
      "float bitsToFloat(bool bits[32]) {\n" +
      "  float signBit = float(bits[0]) * -2.0 + 1.0;\n" +
      "  float exponent = getExponent(bits);\n" +
      "  bool subnormal = abs(exponent - 0.0) < 0.01;\n" +
      "  float mantissa = getMantissa(bits, subnormal);\n" +
      "  float exponentBias = 127.0;\n" +
      "  return signBit * mantissa * exp2(exponent - exponentBias - 23.0);\n" +
      "}\n" +
      "float rgbaToFloat(vec4 texelRGBA, bool littleEndian) {\n" +
      "  ivec4 rgbaBytes = floatsToBytes(texelRGBA, littleEndian);\n" +
      "  bool bits[32];\n" +
      "  bytesToBits(rgbaBytes, bits);\n" +
      "  return bitsToFloat(bits);\n" +
      "}\n" +
      "\n" +
      "void main() {\n" +
      "  // udSDK colour buffer is BGRA; swizzle into RGBA.\n" +
      "  out_FragColor = texture(udImage, v_st).bgra;\n" +
      "  float distanceF = rgbaToFloat(texture(udDepth, v_st), true);\n" +
      "  if (distanceF == 1.0) discard;\n" +
      "  vec4 clipPosition = vec4(v_st * 2.0 - 1.0, distanceF, 1.0);\n" +
      "  vec4 eyePosition = czm_inverseProjection * clipPosition;\n" +
      "  eyePosition /= eyePosition.w;\n" +
      "  float distanceM = length((czm_inverseView * eyePosition).xyz - czm_viewerPositionWC);\n" +
      "  czm_writeLogDepth(distanceM);\n" +
      "}\n";

    var attributeLocations = { position: 0, textureCoordinates: 1 };

    function ensureTextures(context, width, height) {
      if (colourTextureGL && width === prevWidth && height === prevHeight) return;
      if (colourTextureGL) { colourTextureGL.destroy(); colourTextureGL = null; }
      if (udTextureDepth)  { udTextureDepth.destroy();  udTextureDepth  = null; }
      colourTextureGL = new Cesium.Texture({
        context: context,
        pixelFormat: Cesium.PixelFormat.RGBA,
        width: width,
        height: height,
      });
      udTextureDepth = new Cesium.Texture({
        context: context,
        pixelFormat: Cesium.PixelFormat.RGBA,
        width: width,
        height: height,
      });
      prevWidth = width;
      prevHeight = height;
    }

    function buildCommand(context) {
      var positions = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
      var sts = new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]);

      var geometry = new Cesium.Geometry({
        attributes: {
          position: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.FLOAT,
            componentsPerAttribute: 2,
            values: positions,
          }),
          textureCoordinates: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.FLOAT,
            componentsPerAttribute: 2,
            values: sts,
          }),
        },
        primitiveType: Cesium.PrimitiveType.TRIANGLES,
      });

      var vertexArray = Cesium.VertexArray.fromGeometry({
        context: context,
        geometry: geometry,
        attributeLocations: attributeLocations,
        bufferUsage: Cesium.BufferUsage.STATIC_DRAW,
      });

      var renderState = Cesium.RenderState.fromCache(
        Cesium.Appearance.getDefaultRenderState(false, true, undefined)
      );

      var vertexShaderSource = new Cesium.ShaderSource({ sources: [vertexShader] });
      var fragmentShaderSource = new Cesium.ShaderSource({
        sources: [fragmentShader],
        defines: ["LOG_DEPTH"],
      });

      var shaderProgram = Cesium.ShaderProgram.fromCache({
        context: context,
        vertexShaderSource: vertexShaderSource,
        fragmentShaderSource: fragmentShaderSource,
        attributeLocations: attributeLocations,
      });

      var uniformMap = {
        udImage: function () {
          return colourTextureGL || context.defaultTexture;
        },
        udDepth: function () {
          return udTextureDepth || context.defaultTexture;
        },
      };

      return new Cesium.DrawCommand({
        vertexArray: vertexArray,
        primitiveType: Cesium.PrimitiveType.TRIANGLES,
        renderState: renderState,
        shaderProgram: shaderProgram,
        uniformMap: uniformMap,
        owner: primitive,
        pass: Cesium.Pass.OPAQUE,
      });
    }

    function renderUd(frameState) {
      var width = viewer.canvas.width;
      var height = viewer.canvas.height;

      if (width !== prevWidth || height !== prevHeight) {
        udSDKJS_ResizeScene(width, height, 0, 0);
        ensureTextures(frameState.context, width, height);
      }

      var v = frameState.camera.viewMatrix;
      udSDKJS_SetMatrix("view",
        v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7],
        v[8], v[9], v[10], v[11], v[12], v[13], v[14], v[15]);

      var p = frameState.camera.frustum.projectionMatrix;
      udSDKJS_SetMatrix("projection",
        p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7],
        p[8], p[9], p[10], p[11], p[12], p[13], p[14], p[15]);

      udSDKJS_RenderQueue();

      var colPtr = udSDKJS_GetColourBuffer();
      var colData = new Uint8Array(window.HEAPU8.subarray(colPtr, colPtr + width * height * 4));
      colourTextureGL.copyFrom({
        source: { width: width, height: height, arrayBufferView: colData },
      });

      var depthPtr = udSDKJS_GetDepthBuffer();
      var depthData = new Uint8Array(window.HEAPU8.subarray(depthPtr, depthPtr + width * height * 4));
      udTextureDepth.copyFrom({
        source: { width: width, height: height, arrayBufferView: depthData },
      });

      if (!command) command = buildCommand(frameState.context);
      frameState.commandList.push(command);
    }

    var primitive = {
      show: true,
      isDestroyed: function () { return false; },
      destroy: function () {
        if (command && command.shaderProgram) {
          try { command.shaderProgram.destroy(); } catch (_) { }
        }
        if (colourTextureGL) { try { colourTextureGL.destroy(); } catch (_) { } colourTextureGL = null; }
        if (udTextureDepth)  { try { udTextureDepth.destroy();  } catch (_) { } udTextureDepth  = null; }
        command = null;
        return Cesium.destroyObject(this);
      },
      update: function (frameState) {
        if (!this.show || !isReady()) return;

        // udSDK is an Emscripten wasm module with Asyncify; some calls
        // (notably the worker-coordination paths inside RenderQueue) yield
        // by `throw "unwind"`. The emscripten runtime normally catches that
        // at the wasm boundary, but if it escapes here Cesium's render loop
        // catches it as a fatal renderError and stops rendering forever.
        // Swallow the unwind, drop the frame, and try again next tick — the
        // last good colour/depth buffer stays bound on the textures.
        try {
          renderUd(frameState);
        } catch (e) {
          if (e !== "unwind") throw e;
        }
      },
    };

    return primitive;
  }

  // ---- built-in sign-in UI ----------------------------------------------

  function renderSignInUI(host, label, onClick) {
    var box = document.createElement("div");
    box.className = "udsdk-cesium-login";
    box.style.cssText = [
      "position:absolute",
      "bottom:50px",
      "right:12px",
      "padding:12px",
      "background:rgba(0,0,0,0.5)",
      "color:white",
      "z-index:100",
      "border-radius:4px",
      "font:500 14px system-ui,sans-serif",
    ].join(";");

    var btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.style.cssText = [
      "display:block",
      "padding:8px 16px",
      "font:inherit",
      "background:#0079c1",
      "color:white",
      "border:none",
      "border-radius:4px",
      "cursor:pointer",
    ].join(";");
    btn.addEventListener("mouseover", function () { btn.style.background = "#005e95"; });
    btn.addEventListener("mouseout", function () { btn.style.background = "#0079c1"; });
    btn.addEventListener("click", onClick);

    var err = document.createElement("span");
    err.className = "udsdk-cesium-error";
    err.style.cssText = "display:block;margin-top:6px;color:#ff8888;max-width:260px;font:400 12px system-ui,sans-serif";

    box.appendChild(btn);
    box.appendChild(err);

    if (getComputedStyle(host).position === "static") {
      host.style.position = "relative";
    }
    host.appendChild(box);

    return {
      element: box,
      setError: function (msg) { err.textContent = msg || ""; },
      setBusy: function (busy) { btn.disabled = !!busy; btn.style.opacity = busy ? "0.6" : "1"; },
      remove: function () { if (box.parentElement) box.parentElement.removeChild(box); },
    };
  }

  // ---- main entry --------------------------------------------------------

  function attach(viewer, opts) {
    opts = opts || {};
    if (!viewer || !viewer.scene || !viewer.canvas) {
      throw new Error("udsdk-cesium: viewer is required (got: " + viewer + ")");
    }
    if (!window.Cesium) {
      throw new Error("udsdk-cesium: Cesium global not found. Load Cesium before this script.");
    }

    var options = Object.assign({
      // Derive a host-based default so the udCloud OAuth consent screen
      // shows a recognisable identifier without the customer setting one.
      clientName: "cesium-" + (window.location.hostname || "unknown"),
      models: [],
      signInUI: "auto",        // "auto" | false
      signInLabel: "Sign in to udCloud",
      baseUrl: null,           // override CDN base
      autoEnable: true,        // make the primitive visible immediately
      autoFlyTo: true,         // fly camera to first model on load
      onStatus: null,          // callback(text) for emscripten loader status
      serverAddress: null,     // override udCloud server; default is
                               // https://udcloud.nuclideon.com/ — set this for
                               // staging / self-hosted / regional deployments
      tryDomainLogin: "auto",  // "auto" to try silent domain/SSO sign-in
                               // first; false to always use the OAuth popup
    }, opts);

    var base = resolveBase({ baseUrl: options.baseUrl });

    var controller = new EventTarget();
    var signedIn = false;
    var udReady = false;
    var primitive = null;
    var ui = null;
    var destroyed = false;
    var flownTo = false;

    function loadModel(spec) {
      if (typeof spec === "string") spec = { url: spec };
      var url = spec.url;
      var zOffset = spec.zOffset != null ? spec.zOffset : 0;
      var zone = spec.zone != null ? spec.zone : 4978; // WGS84 ECEF — Cesium's native frame

      return udSDKJS_LoadModel(url).then(function (handle) {
        var slot = udSDKJS_RenderQueueAddModel(handle, zOffset, zone);
        if (slot < 0) {
          var err = new Error(udSDKJS_GetErrorString(slot));
          err.code = slot;
          controller.dispatchEvent(new CustomEvent("model-error", {
            detail: { url: url, code: slot, error: err },
          }));
          throw err;
        }
        if (spec.classification) udSDKJS_RenderQueueItem_SetClassification(slot);

        // Camera fly-to: opt-out per spec, otherwise fly to first loaded model.
        var shouldFly = (spec.flyTo === true) ||
          (options.autoFlyTo && !flownTo && spec.flyTo !== false);
        if (shouldFly) {
          try {
            var details = udSDKJS_GetHeaderData(handle);
            if (details && details.latLong) {
              var pos = window.Cesium.Cartesian3.fromDegrees(
                details.latLong[1], details.latLong[0], 0.0
              );
              viewer.camera.flyToBoundingSphere(
                new window.Cesium.BoundingSphere(pos, details.scaledRange || 10000)
              );
              flownTo = true;
            }
          } catch (_) { /* fly-to is best-effort */ }
        }

        controller.dispatchEvent(new CustomEvent("model-loaded", {
          detail: { url: url, handle: handle, slot: slot },
        }));
        return { handle: handle, slot: slot };
      }, function (code) {
        var err = new Error(udSDKJS_GetErrorString(code));
        err.code = code;
        controller.dispatchEvent(new CustomEvent("model-error", {
          detail: { url: url, code: code, error: err },
        }));
        throw err;
      });
    }

    function afterSignIn(method) {
      signedIn = true;
      udReady = true;
      if (ui) { ui.remove(); ui = null; }
      controller.dispatchEvent(new CustomEvent("signed-in", { detail: { method: method } }));
      viewer.scene.requestRender();
      return Promise.all(options.models.map(function (m) {
        return loadModel(m).catch(function () { /* event already fired */ });
      }));
    }

    // IMPORTANT: signIn() must be invoked from a user gesture (click / keydown)
    // so the browser trusts the popup. The built-in UI handles this for you.
    function signIn() {
      if (signedIn) return Promise.resolve();
      var authWindow = window.open("about:blank", "udCloudAuth", "width=600,height=700");

      if (ui) { ui.setBusy(true); ui.setError(""); }

      return udSDKJS_ConnectStart(options.clientName).then(function (approveUrl) {
        if (authWindow) {
          authWindow.location.href = approveUrl;
        } else {
          // Popup blocked even from the gesture — fall back to full redirect.
          window.location.href = approveUrl;
          throw new Error("udsdk-cesium: popup blocked; fell back to redirect");
        }
        return udSDKJS_ConnectComplete();
      }).then(function () {
        return afterSignIn("oauth");
      }, function (code) {
        var msg = (typeof code === "number")
          ? udSDKJS_GetErrorString(code) + " (code " + code + ")"
          : String(code && code.message || code);
        var err = new Error(msg);
        err.code = code;
        if (ui) { ui.setBusy(false); ui.setError("udSDK: " + msg); }
        controller.dispatchEvent(new CustomEvent("sign-in-error", {
          detail: { code: code, error: err },
        }));
        throw err;
      });
    }

    var ready = bootUdSDK(base, options.onStatus).then(function () {
      if (destroyed) return;

      // Must be set after RegisterShared (called in postRun) and before any
      // ConnectStart / CreateSharedFrom_udCloud.
      if (options.serverAddress) {
        var rc = udSDKJS_SetServerAddress(options.serverAddress);
        if (rc !== 0) {
          throw new Error(
            "udsdk-cesium: SetServerAddress(\"" + options.serverAddress + "\") failed: " +
            udSDKJS_GetErrorString(rc) + " (code " + rc + ")"
          );
        }
      }

      primitive = createUdSDKPrimitive(viewer, function () { return udReady; });
      primitive.show = !!options.autoEnable;
      viewer.scene.primitives.add(primitive);

      // Domain-first sign-in: CreateSharedFrom_udCloud(appName, null) tries
      // domain auth when the key argument is null. If the browser already has
      // a valid session with the configured udCloud server (typically via
      // corporate SSO), this succeeds silently and we skip the OAuth popup.
      if (options.tryDomainLogin !== false) {
        return udSDKJS_CreateSharedFrom_udCloud(options.clientName, null).then(
          function () { if (!destroyed) afterSignIn("domain"); },
          function () { /* fall through to OAuth UI */ }
        );
      }
    }).then(function () {
      if (destroyed) return controller;

      if (!signedIn && options.signInUI === "auto") {
        ui = renderSignInUI(viewer.container, options.signInLabel, function () {
          signIn().catch(function () { /* surfaced via UI/events */ });
        });
      }

      controller.dispatchEvent(new Event("ready"));
      return controller;
    }).catch(function (e) {
      controller.dispatchEvent(new CustomEvent("error", { detail: { error: e } }));
      throw e;
    });

    Object.defineProperties(controller, {
      signIn:    { value: signIn,    enumerable: true },
      loadModel: { value: loadModel, enumerable: true },
      ready:     { value: ready,     enumerable: true },
      enabled: {
        enumerable: true,
        get: function () { return primitive ? primitive.show : false; },
        set: function (v) {
          if (primitive) {
            primitive.show = !!v;
            viewer.scene.requestRender();
          }
        },
      },
      signedIn:  { enumerable: true, get: function () { return signedIn; } },
      viewer:    { enumerable: true, get: function () { return viewer; } },
      primitive: { enumerable: true, get: function () { return primitive; } },
      destroy: {
        value: function () {
          destroyed = true;
          if (ui) { ui.remove(); ui = null; }
          if (primitive && !viewer.isDestroyed()) {
            try { viewer.scene.primitives.remove(primitive); } catch (_) { }
          }
          primitive = null;
        },
      },
    });

    return controller;
  }

  // ---- public API --------------------------------------------------------

  window.udSDKCesium = {
    version: "1.0.0",
    sdkVersion: SDK_VERSION,
    attach: attach,
    // exposed for power users / testing
    _bootUdSDK: bootUdSDK,
  };
})();
