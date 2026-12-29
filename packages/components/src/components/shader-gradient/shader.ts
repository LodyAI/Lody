import { GRADIENT_STOPS } from './palettes';

export const GRADIENT_SHAPES = ['linear', 'radial', 'mesh', 'ribbon', 'horizon'] as const;
export type GradientShape = (typeof GRADIENT_SHAPES)[number];

export const GRADIENT_SURFACES = [
  'clean',
  'grain',
  'dither',
  'pixel',
  'halftone',
  'ribbed-glass',
  'thread',
  'smoke',
  'liquid-metal',
  'silk',
] as const;
export type GradientSurface = (typeof GRADIENT_SURFACES)[number];

export const VERTEX = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0., 1.); }`;

/**
 * Shape first, as one number per pixel: its place in the colour list. The
 * surface moves that number, and only the last line turns it into a colour, so
 * every surface works on every shape.
 *
 * The clock reaches the shape alone. Grain, cells and weave are functions of the
 * position in CSS pixels, so they hold still while the shape passes under them.
 */
export const FRAGMENT = `#version 300 es
precision highp float;
out vec4 outColor;
uniform vec2 uSize;
uniform float uSpill;
uniform float uDensity;
uniform float uTime;
uniform int uShape;
uniform int uSurface;
uniform vec3 uStops[${GRADIENT_STOPS}];

const float TAU = 6.2831853;
const float LAST = ${(GRADIENT_STOPS - 1).toFixed(1)};

float hash(vec2 c) {
  vec3 h = fract(vec3(c.xyx) * .1031);
  h += dot(h, h.yzx + 33.33);
  return fract((h.x + h.y) * h.z);
}
float noise(vec2 x) {
  vec2 i = floor(x), f = fract(x);
  f = f * f * f * (f * (f * 6. - 15.) + 10.);
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), f.x),
             mix(hash(i + vec2(0., 1.)), hash(i + 1.), f.x), f.y);
}
float fbm(vec2 x) {
  float sum = 0., amp = .5;
  for (int i = 0; i < 4; i++) {
    sum += amp * noise(x);
    x = mat2(1.6, 1.2, -1.2, 1.6) * x + 7.3;
    amp *= .5;
  }
  return sum;
}
float bayer(vec2 c) {
  ivec2 i = ivec2(mod(c, 8.));
  int x = i.x ^ i.y, y = i.y, v = 0;
  for (int b = 0; b < 3; b++) {
    v = (v << 2) | (((x >> b) & 1) << 1) | ((y >> b) & 1);
  }
  return (float(v) + .5) / 64.;
}

// One wave takes this many seconds to pass.
float beat(float seconds) { return uTime * TAU / seconds; }

// The dither's cells cover whole screen pixels.
float cellSize() { return max(1., floor(3. * uDensity + .5)) / uDensity; }

vec2 centred(vec2 at) { return (at - .5 * uSize) / min(uSize.x, uSize.y); }

float linearShape(vec2 q) {
  float along = dot(q, normalize(vec2(.82, .57)));
  float across = dot(q, normalize(vec2(-.57, .82)));
  return .5 + along * .62 + .09 * sin(across * 2.3 + beat(16.))
    + .05 * sin(across * 4.1 - along * 1.7 - beat(21.));
}
float radialShape(vec2 q) {
  vec2 centre = vec2(.42, .24) + .1 * vec2(cos(beat(19.)), sin(beat(16.)));
  vec2 d = (q - centre) * mat2(.96, .28, -.28, .96) * vec2(1., 1.22);
  return 1.04 - length(d) * .86 - .04 * sin(length(d) * 6. - beat(17.));
}
float meshShape(vec2 q) {
  float sum = 0., weight = 0.;
  for (int i = 0; i < 6; i++) {
    float k = float(i);
    vec2 home = vec2(hash(vec2(k, 3.1)) - .5, hash(vec2(k, 8.7)) - .5) * vec2(1.7, 1.15);
    home += .17 * vec2(sin(beat(17. + k) + k * 2.1), cos(beat(20. - k) + k * 1.3));
    float w = exp(-dot(q - home, q - home) * 5.5) + 1e-4;
    sum += w * fract(.12 + k * .618);
    weight += w;
  }
  return smoothstep(.02, .98, sum / weight);
}
float ribbonShape(vec2 q) {
  float x = q.x * .94 + q.y * .34, y = q.y * .94 - q.x * .34;
  float bend = .2 * sin(x * 2.1 + beat(18.)) + .08 * sin(x * 4.3 - beat(14.) + 1.7);
  float d = y - bend;
  float fold = .5 + .5 * sin(d * 5.2 + .9 * sin(x * 1.6 - beat(20.)));
  float body = exp(-d * d * 3.2);
  return .1 + body * (.32 + .5 * fold) + .1 * x;
}
// A low sun over water. The far rows of the sea are packed, the near ones spread out.
float horizonShape(vec2 q) {
  float line = .13;
  vec2 sun = vec2(.12, -.035 + .01 * sin(beat(20.)));
  float d = length(q - sun);
  if (q.y < line) {
    float cloud = fbm(vec2(q.x * 2. + uTime * .01, q.y * 8.5) + 3.);
    float sky = .16 + .42 * smoothstep(-.55, line, q.y) + .24 * exp(-d * d * 7.)
      + .26 * (smoothstep(.44, .7, cloud) - .3) * smoothstep(line, -.02, q.y);
    return mix(min(sky, .8), 1., smoothstep(.166, .16, d));
  }
  float depth = clamp((q.y - line) / (.5 - line), 0., 1.5);
  float rows = 50. * pow(depth, .62);
  float swell = noise(vec2(q.x * (9. - 5. * min(depth, 1.)) + uTime * .05, rows * .55 - uTime * .16));
  float reach = (.05 + .15 * depth) * (.35 + 1.3 * noise(vec2(rows * .62, uTime * .14 + 4.)));
  float drift = (noise(vec2(rows * .5 + 20., uTime * .12)) - .5) * (.03 + .1 * depth);
  float glint = smoothstep(reach, reach * .55, abs(q.x - sun.x - drift))
    * smoothstep(-.25, .45, sin(rows - uTime * .22));
  return .42 - .3 * depth + (swell - .5) * .3 + glint * (.62 - .26 * depth);
}
float shape(vec2 at) {
  vec2 q = centred(at);
  if (uShape == 0) return linearShape(q);
  if (uShape == 1) return radialShape(q);
  if (uShape == 2) return meshShape(q);
  if (uShape == 3) return ribbonShape(q);
  return horizonShape(q);
}

float surface(vec2 at) {
  if (uSurface == 1) {
    float grain = hash(floor(at * 1.5)) + hash(floor(at * 1.5) + 71.) - 1.;
    return shape(at) + grain * .075;
  }
  if (uSurface == 2) {
    // A cell holds only the palette's own colours.
    float size = cellSize();
    vec2 cell = floor(at / size);
    float v = clamp(shape((cell + .5) * size), 0., 1.) * LAST;
    return min(1., (floor(v) + step(bayer(cell), fract(v))) / LAST);
  }
  if (uSurface == 3) {
    vec2 cell = floor(at / 12.);
    float v = shape((cell + .5) * 12.);
    return v + (hash(cell) - .5) * .07;
  }
  if (uSurface == 4) {
    mat2 turn = mat2(.866, .5, -.5, .866);
    vec2 cell = (floor(turn * at / 6.) + .5) * 6.;
    vec2 middle = cell * turn;
    float v = clamp(shape(middle), 0., 1.);
    float radius = 6. * mix(.12, .66, v);
    float dot_ = smoothstep(radius + .6, radius - .6, length(turn * at - cell));
    return mix(v * .62, min(1., v * 1.05 + .16), dot_);
  }
  if (uSurface == 5) {
    float rib = 26., u = fract(at.x / rib) - .5;
    float lens = u * abs(u) * 4.;
    float v = shape(vec2(at.x + lens * 74., at.y));
    return v + .07 * smoothstep(.1, .5, -u) - .085 * smoothstep(.26, .5, u);
  }
  if (uSurface == 6) {
    float v = shape(at);
    float strand = at.y * .94 - at.x * .34 + v * 88.;
    float line = .5 + .5 * sin(strand * TAU / 4.2);
    float worn = noise(vec2(at.x * .011, floor(strand / 4.2) * 3.7));
    return v + (line - .5) * mix(.05, .22, worn);
  }
  if (uSurface == 7) {
    vec2 q = centred(at) * 1.5;
    vec2 drift = vec2(beat(90.), -beat(70.));
    vec2 warp = vec2(fbm(q + drift), fbm(q + 5.2 - drift));
    float plume = fbm(q * 1.2 + 2.4 * warp);
    return shape(at + (warp - .5) * .5 * min(uSize.x, uSize.y)) * .55 + plume * .9 - .2;
  }
  if (uSurface == 8) {
    vec2 q = centred(at);
    float v = shape(at);
    float bend = v * 9.5 + 2.2 * noise(q * 1.7 + vec2(0., beat(80.)));
    float mirror = .5 + .5 * sin(bend);
    float edge = pow(.5 + .5 * sin(bend * 2. + .8), 5.);
    return clamp(mirror * mirror * .86 + edge * .3, 0., 1.);
  }
  if (uSurface == 9) {
    vec2 q = centred(at);
    float v = shape(at);
    float lean = q.x * .8 + q.y * .6, cross_ = q.y * .8 - q.x * .6;
    float pull = noise(vec2(lean * 1.1, cross_ * 2.2) + 11.);
    float fold = cross_ * 7.5 + v * 4.6 + pull * 3.4;
    float sheen = .5 + .5 * sin(fold);
    float crease = pow(.5 + .5 * sin(fold * 1.9 + pull * 4.), 4.);
    float weave = (hash(floor(vec2(at.x * .5, at.y * 1.5))) - .5) * .028;
    return v * .72 + (sheen - .42) * .3 + crease * .13 + weave;
  }
  return shape(at);
}

vec3 stopAt(float v) {
  float x = clamp(v, 0., 1.) * LAST;
  int i = min(int(x), ${GRADIENT_STOPS - 2});
  // A curve through the stops: straight segments show a bright line at every stop.
  vec3 a = uStops[max(i - 1, 0)], b = uStops[i];
  vec3 c = uStops[i + 1], d = uStops[min(i + 2, ${GRADIENT_STOPS - 1})];
  float f = x - float(i);
  return b + .5 * f * (c - a + f * (2. * a - 5. * b + 4. * c - d + f * (3. * (b - c) + d - a)));
}
vec3 toRgb(vec3 lab) {
  float l = lab.x + .3963377774 * lab.y + .2158037573 * lab.z;
  float m = lab.x - .1055613458 * lab.y - .0638541728 * lab.z;
  float s = lab.x - .0894841775 * lab.y - 1.291485548 * lab.z;
  l = l * l * l; m = m * m * m; s = s * s * s;
  vec3 rgb = clamp(vec3(4.0767416621 * l - 3.3077115913 * m + .2309699292 * s,
                        -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s,
                        -.0041960863 * l - .7034186147 * m + 1.707614701 * s), 0., 1.);
  return mix(rgb * 12.92, 1.055 * pow(rgb, vec3(1. / 2.4)) - .055, step(.0031308, rgb));
}

// How much of the picture is left at a point before its box. It breaks into the
// dither's cells, a little way out above and like water running up a beach below,
// short of the last rows. The cells hold still; only the reach of each row moves.
float remains(vec2 at) {
  if (at.x >= 0.) return 1.;
  float size = cellSize();
  vec2 cell = floor(at / size), c = (cell + .5) * size;
  float y = c.y / uSize.y;
  float low = smoothstep(.5, .7, y);
  float tongue = low * (1. - .62 * smoothstep(.76, .9, y));
  float row = noise(vec2(c.y * mix(.022, .06, low) + 5., uTime * .11));
  float reach = uSpill * mix(.08 + .14 * row, .34 + .62 * row, tongue);
  float far = -c.x / reach;
  float drift = noise(vec2(c.x * .016 - uTime * .1, c.y * mix(.05, .16, low)));
  return step(bayer(cell + 64.), 1.06 - far - (drift - .5) * 1.1 * smoothstep(0., .35, far));
}

void main() {
  vec2 at = gl_FragCoord.xy / uDensity;
  at = vec2(at.x - uSpill, uSize.y - at.y);
  outColor = vec4(0.);
  if (remains(at) == 0.) return;
  // Half a level of fixed noise hides the steps an 8-bit screen would show.
  float band = (hash(gl_FragCoord.xy) + hash(gl_FragCoord.xy + 19.) - 1.) / 255.;
  outColor = vec4(toRgb(stopAt(surface(at))) + band, 1.);
}`;
