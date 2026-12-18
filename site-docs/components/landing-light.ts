// The static poster is the same shader at time zero. Keep the centre dark for
// the headline and put the fine grain on a separate CSS layer.
const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const fragment = `#version 300 es
precision highp float;
in vec2 uv;
uniform float time;
uniform vec2 pixelSize;
out vec4 color;
uniform sampler2D ripples;
uniform float rays;
const float focus = .332;

// Sample a continuous slope field. Reuse it at different scales and speeds
// so the fine ripples can move independently of the underlying swell.
vec2 slopes(vec2 p, float lod) {
  return textureLod(ripples, p / 128., lod).rg - .5;
}

void main() {
  float y = uv.y;
  // Let the shafts travel faster without making fine highlights flicker.
  float beamTime = time * .94;
  float t = time * .62;
  float ray = (uv.x - focus + .15*y) / (1. + 1.2*y);
  float sun = exp2(-48.*ray*ray);
  float blue = exp2(-23.*(uv.x-.87)*(uv.x-.87));

  // Project two scales of occlusion away from the light source.
  vec2 broad = slopes(vec2(62.*ray, 22.) + vec2(beamTime*.98, beamTime*.51), 0.);
  vec2 narrow = slopes(vec2(290.*ray, 38.) - vec2(beamTime*1.6, beamTime*.67), 0.);
  float beam = smoothstep(-.24, .3, broad.x + .59*narrow.x + .22*narrow.y);
  vec3 c = vec3(.008, .048, .105)*exp2(-2.6*y);
  c += (vec3(.020, .13, .256) + vec3(.029, .109, .223)*blue)*exp2(-5.*y);
  c += vec3(.046, .168, .31)*sun*exp2(-4.*y);
  c += vec3(.31, .518, .665)*rays*sun*(.21+.44*beam)*exp2(-3.8*y);
  c += vec3(.12, .20, .29)*rays*blue*(.32+.43*beam)*exp2(-5.*y);

  // Let the reflection break up at the edges of the light, leaving
  // open space over the title instead of a continuous waterline.
  float reach = .18 + .15*sun + .14*blue;
  if (y < reach) {
    float scale = 1. / (1. + 1.65*y);
    vec2 p = vec2((uv.x-.41)*72., y*148.)*scale + vec2(10., 39.);
    vec2 drift = vec2(t, .48*t);
    vec2 low = slopes(p*.54 + drift*.42, 0.);
    vec2 small = p;
    p.y += 2.2*low.x + 1.55*sin(p.x*.72 + .16*p.y + .43*t)
                     + .87*sin(.39*p.x - .52*p.y - .36*t);
    small.y += .58*(p.y-small.y);
    vec2 swell = slopes(p + drift, 0.);
    vec2 chop = slopes(mat2(1.8, 1.1, -1.2, 1.9)*p - drift*.87, 0.);

    // Filter the small ripples by their projected footprint before lighting.
    float lod = max(0., log2(10.*max(72.*pixelSize.x*scale, 148.*pixelSize.y*scale*scale)));
    vec2 crest = slopes(small*4.6 + drift*1.7, max(0., lod-1.3));
    vec2 capillary = slopes(small*10. - drift*1.1, lod);
    vec2 n = swell + .56*chop + .40*crest + .32*capillary;

    // Only a fraction of the tilted facets catch direct sunlight.
    float tilt = n.y + .45*n.x - y*.34;
    float sky = smoothstep(.01, .28, tilt);
    vec2 offset = n - vec2(-ray*1.13, .26);
    float flash = exp2(-130.*dot(offset, offset));
    float rim = exp2(-570.*(tilt-.17)*(tilt-.17));
    float veil = (1.-smoothstep(.045, reach, y))*exp2(-2.7*y);
    c *= 1. + .54*n.y*veil;
    c += vec3(.037, .122, .216)*sky*veil;
    c += vec3(.74, .93, 1.)*(.21+sun*.78+blue*.29)*(flash*.56+rim*.28)*(.95+crest.x)*veil;
    float glitter = smoothstep(.13, .40, crest.x+.83*capillary.x)*smoothstep(.06, .26, tilt);
    c += vec3(.79, .89, .94)*(.15+.91*sun+.29*blue)*glitter*veil;
    c += vec3(.47, .55, .61)*exp2(-175.*ray*ray)*exp2(-9.*y)*(.26+.39*sky)*veil;
  }
  color = vec4(c, 1.);
}`;

// Build a small seamless slope field once. Filtering its mip levels keeps
// subpixel ripples from flickering as they recede into the distance.
function createRipples(gl: WebGL2RenderingContext) {
  const texture = gl.createTexture();
  if (!texture) return;
  const size = 128;
  let seed = 17;
  let values = new Float32Array(size * size * 2);
  let filtered = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    values[i] = seed / 4294967296 - 0.5;
  }
  // Two separable smoothing passes. Each texel holds two components,
  // so wrap horizontally within one row and vertically across the tile.
  const row = 2 * size;
  for (const step of [2, row, 2, row]) {
    const mask = (step === 2 ? row : values.length) - 1;
    for (let i = 0; i < values.length; i++) {
      const a = (i & ~mask) | ((i - step) & mask);
      const b = (i & ~mask) | ((i + step) & mask);
      filtered[i] = (values[a] + 2 * values[i] + values[b]) * 0.25;
    }
    [values, filtered] = [filtered, values];
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  const data = new Uint8Array(values.length);
  for (let i = 0; i < data.length; i++) data[i] = Math.min(255, Math.max(0, 128 + values[i] * 430));
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, size, size, 0, gl.RG, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
  return texture;
}

function link(gl: WebGL2RenderingContext, vert: string, frag: string) {
  const program = gl.createProgram();
  if (!program) return;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vert],
    [gl.FRAGMENT_SHADER, frag],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) {
      gl.deleteProgram(program);
      return;
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
  gl.deleteProgram(program);
}

// Keep the poster in place until the first frame is ready.
export function mountLight(host: HTMLElement) {
  const hero = host.closest<HTMLElement>('.landing-hero');
  const slider = hero?.querySelector<HTMLInputElement>('#water-speed');
  const toggle = hero?.querySelector<HTMLInputElement>('#water-rays');
  const scene = hero?.querySelector<HTMLCanvasElement>('.landing-water__scene canvas');
  if (!hero || !slider || !toggle || !scene) return;
  const mini = scene.getContext('2d');
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'low-power',
    failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return;
  const program = link(gl, vertex, fragment);
  if (!program) return;
  const texture = createRipples(gl);
  if (!texture) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const time = gl.getUniformLocation(program, 'time');
  const pixelSize = gl.getUniformLocation(program, 'pixelSize');
  const raysUniform = gl.getUniformLocation(program, 'rays');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const visible = new Set<Element>();
  let speed = slider.valueAsNumber;
  let frame = 0;
  let previous = 0;
  let seconds = 0;
  let resize = true;

  const render = (now: number) => {
    frame = speed > 0 ? requestAnimationFrame(render) : 0;
    if (speed > 0 && previous && !resize && now - previous < 1000 / 30 - 1) return;
    if (resize) {
      const { clientWidth: w, clientHeight: h } = host;
      const ratio = Math.min(window.devicePixelRatio, 1.5, Math.sqrt(850_000 / (w * h)));
      canvas.width = Math.max(1, Math.round(w * ratio));
      canvas.height = Math.max(1, Math.round(h * ratio));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(pixelSize, 1 / canvas.width, 1 / canvas.height);
      resize = false;
    }
    if (previous) seconds += (speed * Math.min(50, now - previous)) / 1000;
    previous = now;
    gl.uniform1f(time, seconds);
    gl.uniform1f(raysUniform, Number(toggle.checked));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (mini && visible.has(scene)) {
      mini.drawImage(
        canvas,
        0,
        0,
        canvas.width,
        canvas.height * 0.75,
        0,
        0,
        scene.width,
        scene.height
      );
      if (!scene.parentElement!.hasAttribute('data-live')) scene.parentElement!.dataset.live = '';
    }
    if (!canvas.parentElement) {
      host.append(canvas);
      canvas.dataset.ready = '';
    }
  };
  const sync = () => {
    cancelAnimationFrame(frame);
    previous = 0;
    if (document.hidden || motion.matches) return;
    if (!visible.has(host) && !visible.has(scene)) return;
    frame = requestAnimationFrame(render);
  };
  const onInput = () => {
    speed = slider.valueAsNumber;
    // Keep the clock running during a drag. Only a paused scene needs a new frame.
    if (!frame) sync();
  };
  const view = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) visible.add(entry.target);
      else visible.delete(entry.target);
    }
    sync();
  });
  const size = new ResizeObserver(() => {
    resize = true;
    sync();
  });
  view.observe(scene);
  view.observe(host);
  size.observe(host);
  hero.addEventListener('waterchange', onInput);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  canvas.addEventListener('webglcontextlost', dispose);
  function dispose() {
    cancelAnimationFrame(frame);
    hero?.removeEventListener('waterchange', onInput);
    scene?.parentElement?.removeAttribute('data-live');
    mini?.clearRect(0, 0, scene!.width, scene!.height);
    view.disconnect();
    size.disconnect();
    document.removeEventListener('visibilitychange', sync);
    motion.removeEventListener('change', sync);
    canvas.removeEventListener('webglcontextlost', dispose);
    canvas.remove();
    gl?.deleteTexture(texture ?? null);
    gl?.deleteProgram(program ?? null);
  }
  return dispose;
}
