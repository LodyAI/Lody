import { linkProgram } from './landing-webgl';

// The water and its inhabitants share a clock and the same canvas as the chat preview.
const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = vec2(p.x, 1. - p.y);
  gl_Position = vec4(p * 2. - 1., 0., 1.);
}`;

// The visible shafts show the central slice of the water (z = 0).
// Fish sample the same cone at their own depth, before perspective projection.
const lighting = `
uniform float time;
uniform sampler2D ripples;
uniform float rays;
uniform float portrait;

float falloff(float x) {
  return exp2(-x*x);
}

vec3 sunPosition() {
  return vec3(.235 + .04*portrait + .035*sin(time*.58*.48), -.23, 0.);
}

float sunlight(vec3 point) {
  if (rays == 0.) return 0.;
  vec3 offset = point - sunPosition();
  vec2 ray = (offset.xz + vec2(.24*point.y,0.))/offset.y;
  float attenuation = falloff(1.5*ray.x)*falloff(3.6*ray.y)*exp2(-3.55*point.y);
  if (attenuation < .003) return 0.;
  float t = time*.58;
  vec2 soft = textureLod(ripples, vec2(19.*ray.x+t, 27.+.42*t+3.*ray.y)/128., 0.).rg-.5;
  vec2 fine = textureLod(ripples, vec2(68.*ray.x-1.35*t, 10.+.61*t+5.*ray.y)/128., 0.).rg-.5;
  float beam = smoothstep(-.29,.39,soft.x+.28*fine.y);
  return (.22+.78*beam*beam)*attenuation;
}`;

const fragment = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;
${lighting}

// Interpolate the slopes smoothly between texels, even on large swells.
vec2 slope(vec2 p) {
  vec2 f = fract(p);
  p += .68*(smoothstep(0.,1.,f)-f);
  return textureLod(ripples, (p+.5)/128., 0.).rg-.5;
}

void main() {
  float t = time * .58;
  float x = (uv.x - .5) * (1. - .38*portrait) + .5;
  float y = uv.y * (1.-.24*portrait);
  float dx = uv.x - sunPosition().x;
  float skylight = falloff(4.1*dx);
  float east = falloff(4.3*(uv.x-.91));
  float side = 1. - .83*falloff(4.8*(uv.x-.55));

  float shaft = sunlight(vec3(uv.x,y,0.));
  vec3 c = vec3(.006,.042,.11)*exp2(-3.2*y);
  c += vec3(.0,.18,.28)*(skylight+.62*east)*exp2(-3.4*y);
  c += vec3(.19,.64,.68)*shaft;
  c += vec3(.014,.095,.20)*side*falloff(3.*y);

  // Look up at the underside of the waves. Compress distant ripples
  // toward the lower edge of the surface, leaving open water below.
  float reach = .255 + .126*skylight + .09*east + .018*portrait;
  if (y < reach) {
    float depth = 1. / (1. - 1.26*y);
    vec2 p = vec2((x-.32)*30., y*43.)*depth + vec2(15.,33.);
    vec2 current = vec2(.74,.29)*t;
    vec2 roll = slope(.44*p + current*.48);
    p.y += 3.4*roll.x + .96*sin(p.x*.83+.39*t);
    vec2 swell = slope(p+current);
    vec2 crossWave = slope(p*vec2(1.8,2.25) - current*.74 + 1.7*swell);
    vec2 small = slope(p*vec2(4.6,4.2) + current*1.3 + 1.6*crossWave);
    vec2 n = swell+.52*crossWave+.23*small;
    float tilt = n.y+.36*n.x - .36*y;
    float light = (.16+.84*skylight+.27*east)*(1.-.46*smoothstep(.155,.27,y));
    float fade = (1.-smoothstep(.095,reach,y))*(.36+.64*side);
    float pool = smoothstep(-.025,.105,tilt);
    float edge = falloff((tilt-.145)*32.)*smoothstep(-.10,.13,crossWave.x+.62*small.y);
    float sparkle = falloff((n.x+.55*dx)*10.)*falloff((tilt-.18)*16.);
    vec3 wash = mix(vec3(.018,.14,.34),vec3(.04,.43,.46),skylight);
    c *= 1.+fade*(.64*tilt+.3*roll.y);
    c += fade*(.19+.81*pool)*wash;
    c += vec3(.08,.18,.16)*fade*falloff(8.*dx)*(.6+pool);
    c += vec3(.56,.93,.98)*light*fade*(.49*edge+.94*sparkle);
  }
  color = vec4(1.-exp2(-1.48*c),1.);
}`;

// One instanced pass for the shoal and motes. Only their tiny bounding
// rectangles run the silhouette shader, regardless of the water resolution.
const driftVertex = `#version 300 es
${lighting}
uniform vec2 size;
uniform int shoal;
uniform vec4 schools[2];
out vec2 local;
flat out vec3 detail;
out float sun;
const float tau = 6.2831853;

void main() {
  int id = gl_InstanceID;
  vec3 seed = fract((float(id)+.37)*vec3(.618034,.414214,.754878));
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1)*2.-1.;
  vec2 pos, delta;
  sun = 0.;
  if (id < 2*shoal) {
    vec4 school = schools[id/shoal];
    float progress = (time-school.x)/max(.01,abs(school.y));
    float fast = step(0.,school.z);
    float phase = tau*abs(school.z);
    seed = fract(seed+abs(school.z)*vec3(1.3,2.7,4.1));
    if (school.y==0. || progress<0. || progress>1. || seed.z < .22*fract(phase)) {
      gl_Position = vec4(2.,2.,0.,1.);
      return;
    }

    // Follow a shared, curved path. The front turns first, then the rest
    // follow in a loose spindle, widest near its middle.
    float direction = sign(school.y);
    float rank = (float(id%shoal)+.5)/float(shoal);
    float width = sqrt(4.*rank*(1.-rank));
    float trail = (.5-rank)*mix(.239,.187,fast);
    float path = progress-.5;
    float arc = tau*(path+.73*trail)+phase;
    float burst = fast*.024*sin(4.*(tau*path+phase)+3.*trail);
    float x = direction*(1.68*path+trail+burst+.008*sin(time+seed.z*tau));
    float z = .082*sin(arc)+.108*width*(seed.z-.5);
    float y = school.w+.034*sin(1.6*arc)+(.139-.042*fast)*width*(seed.y-.5)
              +.009*sin(time*1.16+tau*seed.x);
    vec2 centre = vec2(.5,max(100./size.y,.263));
    vec3 fish = vec3(centre+vec2(x,y*min(.86,390./size.y)),z);
    float scale = 1./(1.+z);
    pos = (centre+(fish.xy-centre)*scale)*size;
    float lengthPx = clamp(size.x*.021,17.,29.)*(.75+.33*seed.z)*scale*(1.-.24*fast);
    float beat = time*(7.+10.*fast+seed.x*2.)+tau*seed.y;
    float pitch = .13*cos(1.6*arc)+.06*cos(time*1.16+tau*seed.x);
    delta = corner*lengthPx*vec2(.54,.34-.122*fast);
    delta.y += direction*pitch*delta.x;
    local = vec2(corner.x*direction,corner.y);
    vec3 point = fish+vec3(delta/(size*scale),0.);
    point.y *= 1.-.24*portrait;
    sun = smoothstep(.012,.37,sunlight(point));
    detail = vec3((.43+.12*fast)*scale,sin(beat),fast);
  } else {
    // Larger, softer grains move faster than distant specks.
    float near = seed.z*seed.z;
    pos = fract(seed.xy + vec2(.003,-.013)*time*(.19+near))*size;
    pos.x += 5.*sin(time*.33+25.*seed.y);
    float lit = 1.-smoothstep(.08,.56,abs(pos.x/size.x-.22));
    delta = corner*(1.25+3.8*near*near);
    local = corner;
    detail = vec3(-(.05+.25*lit)*(.9-.65*near),0.,0.);
  }
  gl_Position = vec4((pos+delta)/size*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
}`;

const driftFragment = `#version 300 es
precision highp float;
in vec2 local;
flat in vec3 detail;
in float sun;
out vec4 color;
void main() {
  if (detail.x < 0.) {
    color = vec4(.65,.89,1.,-detail.x*exp2(-5.*dot(local,local)));
    return;
  }
  // A round forehead and asymmetric belly narrow into the tail stalk.
  // Bending increases towards the tail, leaving the eye and head steady.
  float x = local.x;
  float bend = max(0.,.29-x);
  float y = local.y - detail.y*.139*bend*bend;
  float glass = 1.-detail.z;
  float u = clamp((x+.56)/1.48,0.,1.);
  float section = sqrt(u*(1.-u))*(.20+1.16*u);
  float top = section*(1.07-.22*u);
  float belly = section*(.8+.29*glass);
  float body = min(min(.92-x,x+.56),min(top+y,belly-y));
  // Swept, translucent dorsal and anal fins and two tapering caudal lobes.
  float fin = min(.59-abs(y),.25-abs(x+.68*abs(y)-.34));
  float stalk = min(.09-abs(y),.15-abs(x+.48));
  float lobe = abs(y);
  float tail = min(-.49-x-.73*lobe,x+.68+.75*lobe-.55*y*y);
  float edge = max(max(body,stalk),max(tail,fin-.16*detail.z));
  float aa = max(.025,.52*fwidth(edge));
  float alpha = smoothstep(-aa,aa,edge);
  float rim = (1.-smoothstep(.02,.43,abs(y+.67*top)))*smoothstep(-.56,.10,x);
  float eye = 1.-smoothstep(.045,.045+aa,length(vec2(x-.658,.65*y+.05)));
  float scaleLight = (.33+.56*rim)*(1.-eye);
  vec3 silver = mix(vec3(.24,.69,.90),vec3(.78,1.,.95),scaleLight);
  vec3 tint = mix(vec3(.002,.017,.041),silver,sun*(.43+.57*scaleLight));
  float opacity = detail.x*(1.-.54*glass*(1.-scaleLight))+sun*scaleLight*(.17+.2*glass);
  color = vec4(tint,alpha*(opacity+.34*eye));
}`;

// Reuse the same seamless field for surface slopes and shafts of light.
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
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  return texture;
}

// Reveal the canvas only after drawing its first frame.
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
  const program = linkProgram(gl, vertex, fragment);
  if (!program) return;
  const texture = createRipples(gl);
  if (!texture) {
    gl.deleteProgram(program);
    return;
  }
  const drift = linkProgram(gl, driftVertex, driftFragment);
  const driftTime = drift ? gl.getUniformLocation(drift, 'time') : null;
  const driftSize = drift ? gl.getUniformLocation(drift, 'size') : null;
  const shoal = drift ? gl.getUniformLocation(drift, 'shoal') : null;
  const driftRays = drift ? gl.getUniformLocation(drift, 'rays') : null;
  const driftCrop = drift ? gl.getUniformLocation(drift, 'portrait') : null;
  const schools = drift ? gl.getUniformLocation(drift, 'schools[0]') : null;
  const passes = new Float32Array(8);
  let nextPass = 0;
  let instances = 0;
  const time = gl.getUniformLocation(program, 'time');
  const crop = gl.getUniformLocation(program, 'portrait');
  const touch = matchMedia('(any-pointer: coarse), (hover: none)').matches;
  const raysUniform = gl.getUniformLocation(program, 'rays');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const visible = new Set<Element>();
  let speed = slider.valueAsNumber;
  let frame = 0;
  let previous = 0;
  let seconds = 0;
  let resize = true;
  let previewHeight = 0;
  let lastRays = -1;

  // Schedule in scene time so a pause, speed change or hidden tab never
  // advances the fish separately from the light. Both ends are off camera.
  function scheduleSchools() {
    const first = nextPass === 0;
    const pair = Math.random() < 0.45;
    const fast = Math.random() < (first ? 0.25 : 0.5);
    const direction = first || Math.random() < 0.5 ? 1 : -1;
    const lane = (Math.random() < 0.5 ? -1 : 1) * (0.014 + Math.random() * 0.02);
    passes.fill(0);
    for (let i = 0; i < (pair ? 2 : 1); i++) {
      const dart = i === 0 ? fast : !fast;
      const duration = dart ? 4.8 + Math.random() * 1.8 : 17 + Math.random() * 6;
      const start =
        i === 0 ? seconds - (first ? duration * 0.29 : 0) : seconds + 1 + Math.random() * 3;
      // Signed duration encodes heading. The seed sign selects the body type.
      passes[4 * i] = start;
      passes[4 * i + 1] = duration * (i === 0 ? direction : -direction);
      passes[4 * i + 2] = (1 + Math.random()) * (dart ? 1 : -1);
      passes[4 * i + 3] = i === 0 ? lane : -lane;
      nextPass = Math.max(nextPass, start + duration);
    }
    nextPass += Math.random() * 1.6;
  }

  const render = (now: number) => {
    frame = speed > 0 ? requestAnimationFrame(render) : 0;
    if (speed > 0 && previous && !resize && now - previous < 1000 / 30 - 1) return;
    if (resize) {
      const { clientWidth: w, clientHeight: h } = host;
      const budget = touch ? 320_000 : 850_000;
      const ratio = Math.min(window.devicePixelRatio, 1.5, Math.sqrt(budget / (w * h)));
      canvas.width = Math.max(1, Math.round(w * ratio));
      canvas.height = Math.max(1, Math.round(h * ratio));
      gl.viewport(0, 0, canvas.width, canvas.height);
      previewHeight = Math.min(canvas.height * 0.75, canvas.width * 0.4);
      const top = Math.ceil(previewHeight);
      gl.scissor(0, canvas.height - top, canvas.width, top);
      const portrait = Math.min(1, Math.max(0, (768 - w) / 360));
      if (drift) {
        const fish = w < 600 ? 11 : 21;
        instances = 2 * fish + (touch ? 90 : 240);
        gl.useProgram(drift);
        gl.uniform2f(driftSize, w, h);
        gl.uniform1i(shoal, fish);
        gl.uniform1f(driftCrop, portrait);
      }
      gl.useProgram(program);
      gl.uniform1f(crop, portrait);
      resize = false;
    }
    if (previous) seconds += (speed * Math.min(50, now - previous)) / 1000;
    previous = now;
    // The in-chat preview only samples the top of the surface.
    if (visible.has(host)) gl.disable(gl.SCISSOR_TEST);
    else gl.enable(gl.SCISSOR_TEST);
    const rays = Number(toggle.checked);
    if (rays !== lastRays) gl.uniform1f(raysUniform, rays);
    gl.uniform1f(time, seconds);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (drift) {
      gl.useProgram(drift);
      if (seconds >= nextPass) {
        scheduleSchools();
        gl.uniform4fv(schools, passes);
      }
      gl.uniform1f(driftTime, seconds);
      if (rays !== lastRays) gl.uniform1f(driftRays, rays);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instances);
      gl.disable(gl.BLEND);
      gl.useProgram(program);
    }
    lastRays = rays;
    if (mini && visible.has(scene)) {
      mini.drawImage(canvas, 0, 0, canvas.width, previewHeight, 0, 0, scene.width, scene.height);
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
    if (drift) gl?.deleteProgram(drift);
    gl?.deleteProgram(program ?? null);
  }
  return dispose;
}
