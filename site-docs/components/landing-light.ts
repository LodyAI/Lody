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
out vec4 color;
// Refract a narrow band of skylight into a fan of soft shafts. Samples along
// the same ray meet the same point on the surface, even as the waves move.
float shafts(float x, float t) {
  float wave = x + .045*sin(7.*x + t) + .012*sin(19.*x - t);
  float a = sin(29.*wave + .7*t) + .55*sin(52.*wave - .8*t);
  float b = sin(81.*wave - .4*t + .4*sin(165.*x + t));
  return .55 + .2*a + .13*b;
}

// Foreshorten the distant water, then bend the surface at successively
// smaller scales. Each pair of waves travels in different directions.
vec2 surface(vec2 pos, float t) {
  vec2 p = vec2((pos.x - .38)*9.9, pos.y*21.5) / (1. + 1.64*pos.y);
  p += .165*sin(mat2(3.87, 1.63, -2.1, 4.65)*p + vec2(.73, -.91)*t);
  p += .075*sin(mat2(5.71, 8.21, 6.54, -4.52)*p + vec2(-.7, 1.)*t);
  p += .022*cos(mat2(14.3, -11.6, 9.32, 18.32)*p + vec2(1.7, .68)*t);
  p += .011*sin(mat2(28., 18., -21., 37.)*p + vec2(.95, -1.5)*t);
  return p + vec2(1.1, 1.18);
}

float caustics(vec2 p, float t) {
  vec3 phase = vec3(dot(p, vec2(4.6, 1.7)), dot(p, vec2(-1.5, 4.6)), dot(p, vec2(3.19, -3.5)));
  vec3 swell = sin(phase + vec3(.88*t + 2., -.74*t, .9*t));
  vec3 waves = swell + .27*cos(phase.yzx*1.83 - vec3(.66, .97, -1.)*t);

  // The gap between the two highest waves vanishes along branching folds.
  // Give each fold a narrow core and a softer halo that fades in the troughs.
  float high = max(waves.x, max(waves.y, waves.z));
  float low = min(waves.x, min(waves.y, waves.z));
  float gap = max(0., 2.*high + low - (waves.x + waves.y + waves.z));
  float energy = .18 + .82*smoothstep(-.32, .66, dot(swell, vec3(.44, .29, .31)));
  return energy * (.60*exp2(-gap/.085) + .31*exp2(-2.6*gap));
}

void main() {
  float depth = uv.y;
  float t = time * .13;
  float ray = (uv.x + .36*depth) / (1. + .40*depth);
  float sun = exp2(-32.*(ray-.16)*(ray-.16));
  float blue = exp2(-21.*(ray-.91)*(ray-.91));
  float beam = shafts(ray, t);
  float falloff = exp2(-2.9*depth);
  vec3 c = vec3(.018,.090,.15) * falloff;
  c += vec3(.035,.36,.41) * sun * (.24 + beam) * falloff;
  c += vec3(.03,.17,.34) * blue * (.48 + .62*beam) * falloff;
  // Below the surface only the soft shafts remain.
  if (depth < .39) {
    vec2 p = surface(uv, t);
    float scatter = .72 + .22*cos(5.4*p.x + 1.7*p.y + t) + .16*sin(8.2*p.y - 3.4*p.x - .52*t);
    float light = (sun + .55*blue) * (.50 + .62*beam) * scatter;
    float fade = exp2(-7.6*depth) * (1. - smoothstep(.18, .39, depth));
    c += vec3(.38,.72,.76) * caustics(p, t) * light * fade;
  }
  color = vec4(c,1.);
}
`;

// A single full-screen triangle. No mesh, textures, or per-frame allocation.
export function mountLight(host: HTMLElement) {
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
  const program = gl.createProgram();
  if (!program) return;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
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
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const time = gl.getUniformLocation(program, 'time');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let frame = 0;
  let previous = 0;
  let seconds = 0;
  let visible = false;
  let resize = true;

  const render = (now: number) => {
    frame = requestAnimationFrame(render);
    // A slow drift needs at most 30 updates per second. Pause the clock offscreen.
    if (!resize && now - previous < 1000 / 30 - 1) return;
    if (resize) {
      const { clientWidth: w, clientHeight: h } = host;
      const ratio = Math.min(window.devicePixelRatio, 1.5, Math.sqrt(1_200_000 / (w * h)));
      canvas.width = Math.max(1, Math.round(w * ratio));
      canvas.height = Math.max(1, Math.round(h * ratio));
      gl.viewport(0, 0, canvas.width, canvas.height);
      resize = false;
    }
    if (previous) seconds += Math.min(100, now - previous) / 1000;
    previous = now;
    gl.uniform1f(time, seconds);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!canvas.isConnected) {
      host.append(canvas);
      canvas.dataset.ready = '';
    }
  };

  const sync = () => {
    cancelAnimationFrame(frame);
    previous = 0;
    if (visible && !document.hidden && !motion.matches) frame = requestAnimationFrame(render);
  };
  const view = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  const size = new ResizeObserver(() => {
    resize = true;
  });
  view.observe(host);
  size.observe(host);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  canvas.addEventListener('webglcontextlost', dispose);
  function dispose() {
    cancelAnimationFrame(frame);
    view.disconnect();
    size.disconnect();
    document.removeEventListener('visibilitychange', sync);
    motion.removeEventListener('change', sync);
    canvas.removeEventListener('webglcontextlost', dispose);
    canvas.remove();
    gl?.deleteProgram(program);
  }
  return dispose;
}
