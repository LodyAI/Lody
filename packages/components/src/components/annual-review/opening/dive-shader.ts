/** Draws a square picture anywhere in the window, turned. The rest of the triangle stays empty. */
export const PLACED_VERTEX = `#version 300 es
in vec2 p;out vec2 vv;uniform vec2 middle,across,down;
void main(){vv=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(middle+across*p.x-down*p.y,0,1);}`;

/**
 * The water over the workspace. Distances are CSS pixels, y down.
 * `deep` is how much water there is. Up to `ring` there is lit paper under it, and
 * the water thins out over the paper within `soft`.
 */
export const WATER_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 size, origin, centre, swimmer;
uniform float pixel, wide, deep, ring, soft, glow, day, T;
out vec4 o;

float h(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * .1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float v(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y);
}
/* Light bent by a moving surface, gathered into threads. */
float caustic(vec2 p, float t) {
  vec2 i = p;
  float c = 1.;
  for (int k = 0; k < 4; k++) {
    float s = t * (1. - 3.5 / float(k + 1));
    i = p + vec2(cos(s - i.x) + sin(s + i.y), sin(s - i.y) + cos(s + i.x));
    c += 1. / length(vec2(p.x / (sin(i.x + s) / .005), p.y / (cos(i.y + s) / .005)));
  }
  c = 1.17 - pow(c / 4., 1.4);
  return pow(abs(c), 8.);
}
/* Specks adrift, brighter where the jellyfish passes. */
float drift(vec2 p, float cell, float speed) {
  p.y += T * speed;
  vec2 i = floor(p / cell), f = fract(p / cell) - .5;
  vec2 at = (vec2(h(i), h(i + 7.7)) - .5) * .7;
  float r = mix(.012, .034, h(i + 3.1));
  return smoothstep(r, r * .25, length(f - at)) * step(.55, h(i + 1.9)) * (.55 + .45 * sin(T * 2. + h(i) * 40.));
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y * pixel - gl_FragCoord.y) / pixel;
  vec2 uv = p / size;
  float reach = length(size);

  /* It darkens outwards from what was pressed. */
  float come = smoothstep(0., .34, deep * 1.34 - distance(p, origin) / reach);

  float toRing = distance(p, centre) - ring;
  /* A wave pushed ahead of the light bends what is seen through it. */
  float wave = ring > 0. ? exp(-pow((toRing - 46.) / 46., 2.)) * smoothstep(0., 160., ring) : 0.;
  vec2 push = normalize(p - centre + 1e-4) * wave;
  vec2 q = p + push * 26.;

  vec3 top = vec3(.050, .215, .345), bottom = vec3(.010, .040, .105);
  vec3 water = mix(top, bottom, smoothstep(-.1, 1., q.y / size.y));
  float near = distance(p, swimmer);
  float lamp = exp(-near / (wide * 1.1)) * glow;
  float light = caustic(mod(q / 210. , 6.2832) - 250., T * .55 + 23.);
  float fromAbove = 1. - .75 * uv.y;
  water += vec3(.34, .66, .80) * light * (.16 * fromAbove + .30 * lamp);

  /* Shafts from the surface. */
  float across = q.x / size.x + q.y / size.x * .42;
  float shaft = .5 + .5 * sin(across * 17. + T * .35 + sin(across * 7. - T * .22) * 1.8);
  water += vec3(.22, .46, .58) * pow(shaft, 3.) * pow(1. - uv.y, 1.6) * .32;

  water += vec3(.16, .46, .66) * lamp * .75;
  float specks = drift(q, 92., 9.) + drift(q + 41., 58., 14.) * .7;
  water += vec3(.62, .86, .95) * specks * (.22 + 1.5 * lamp);
  water += vec3(.40, .72, .86) * wave * .06;

  float thick = come * (.90 + .06 * uv.y);
  /* The water draws off the paper softly, a little unevenly. */
  float uneven = v(p / 260. + T * .10) * .7 + v(p.yx / 150. - T * .13) * .3 - .5;
  float left = ring > 0. ? smoothstep(-soft, 0., toRing + soft * uneven * .55 * smoothstep(0., -soft * .3, toRing)) : 1.;
  /* Light from the paper soaks into the water around it before the paper is seen. */
  float soak = ring > 0. ? exp(-max(toRing, 0.) / (24. + soft * .55)) * min(1., ring / 90.) : 0.;
  water = mix(water, vec3(.60, .84, .93), soak * mix(.16, .62, day));
  /* Nothing under the edge may show through, or the edge itself would. */
  thick = mix(thick, come, ring > 0. ? smoothstep(110., 0., toRing) : 0.);
  float alpha = thick * left;
  o = vec4(water * alpha + (h(gl_FragCoord.xy) - .5) / 255. * alpha, alpha);
}`;
