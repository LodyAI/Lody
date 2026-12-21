// The panels and their HTML contents share one camera and one pose per panel.
// Draw each frosted face and shadow, then sweep a curved bevel around the perimeter.
const vertex = `#version 300 es
precision highp float;
uniform mat4 model;
uniform vec2 viewport, size;
uniform float radius, thickness, lens;
uniform bool rim;
out vec2 local;
out vec3 world;
centroid out vec3 normal;

const float PI = 3.14159265;
void main() {
  float depth = 0.;
  vec3 direction = vec3(0.,0.,1.);
  if (rim) {
    // 16 points per corner. Each instance spans a band of the rounded cross-section.
    int point = (gl_VertexID / 2) % 64;
    int corner = point / 16;
    float angle = (float(corner) + float(point % 16)/15.) * PI*.5;
    vec2 outward = vec2(cos(angle),sin(angle));
    vec2 center = mix(vec2(radius), size-radius,
      vec2(corner==0||corner==3,corner<2));
    float arc = (float(gl_InstanceID + gl_VertexID % 2)/8. - .5)*PI;
    direction = vec3(outward*cos(arc),sin(arc));
    local = center + outward*(radius + thickness*.5*(cos(arc)-1.));
    depth = thickness*.5*(sin(arc)-1.);
  } else {
    vec2 corner = vec2(gl_VertexID % 2,gl_VertexID / 2);
    float pad = viewport.x*.09;
    local = mix(vec2(-pad), size+pad, corner);
  }
  normal = mat3(model)*direction;
  world = (model*vec4(local,depth,1.)).xyz;
  gl_Position = vec4(2.*world.xy/viewport*vec2(1.,-1.), 0., 1.-world.z/lens);
}
`;

const fragment = `#version 300 es
precision highp float;
uniform vec2 viewport, size;
uniform float radius, lens, opacity, time, focus, daylight;
uniform bool rim;
in vec2 local;
in vec3 world;
centroid in vec3 normal;
out vec4 color;

float contour(vec2 p) {
  vec2 q = abs(p - size*.5) - size*.5 + radius;
  return length(max(q,0.))+min(max(q.x,q.y),0.)-radius;
}
float beam(float x, float spread) {
  return exp2(-x*x*spread);
}
void main() {
  vec2 p = world.xy / viewport.x;
  vec2 uv = local / size;
  float t = time*.48;
  float drift = p.x+.42*p.y + .11*sin(t+.4);
  vec3 eye = normalize(vec3(0.,0.,lens)-world);
  vec3 n = normalize(normal);
  vec3 r = reflect(-eye,n);
  vec3 aqua = vec3(.38,.94,1.);
  if (rim) {
    // Soft-box reflections are narrowest where the surface turns away.
    float facing = dot(n,eye);
    if (facing<=0.) discard;
    float light = .5+.5*sin(13.*drift+3.*r.y+2.*r.x);
    float edge = pow(1.-min(1.,facing),3.);
    float streak = beam(r.x-.6*r.z+drift,12.) + beam(r.y+.7*r.z-.15,26.);
    vec3 steel = mix(vec3(.055,.085,.105),vec3(.25,.36,.45),daylight);
    vec3 c = mix(steel,vec3(.82,.86,.88), light*.64);
    c += vec3(.82,.95,1.)*(edge*.42 + streak*.52);
    float alpha = opacity*(.25+.19*light+.28*edge);
    color = vec4(c*alpha,alpha);
    return;
  }
  float d = contour(local);
  float aa = max(.25, fwidth(d)*.74);
  float mask = 1.-smoothstep(-aa,aa,d);
  float shadow = max(0.,contour(local-vec2(-.004,.012)*viewport.x))/viewport.x;
  float row = 1.-smoothstep(.075,.21,size.y/viewport.x);
  float shade = (.12*beam(shadow,600.)+.36*beam(shadow,7400.))*(1.-mask)*(1.-.7*row);
  // Fade the outer shadow before the canvas ends, including on the tilted panes.
  vec2 margin = (viewport*.5 - abs(world.xy/(1.-world.z/lens)))/viewport.x;
  shade *= smoothstep(0.,.034,min(margin.x,margin.y));
  if (mask==0. && shade<.001) discard;

  // Two broad studio lights, a skimming ray and caustics under the glass.
  float side = .5+.5*sin(9.*drift+.8*r.x+uv.y*2.);
  float top = beam(uv.y,36.)*(.22+.78*side);
  float ray = p.y - p.x*.54 + .018*sin(p.x*5.+t) + .075*cos(t);
  float stripe = ray+.009*sin(uv.x*3.+uv.y*3.+t);
  float wave = 21.*(p.y-.222) + .65*sin(11.*p.x+t)+.21*sin(27.*p.x-t);
  float glow = beam(p.x-.28,58.)*beam(p.y-.22,185.)*(1.-focus);
  float glimmer = (beam(wave,54.)*beam(p.x-.223,160.)
    +.51*beam(wave-.57+.69*sin(15.*p.x+t),107.))*glow;
  float depth = min(0., d)/viewport.x;
  float lip = exp(depth/.009);
  vec3 dark = vec3(.102,.114,.123)+vec3(.077,.08,.087)*side;
  dark = mix(dark, mix(vec3(.032,.044,.048),vec3(.092,.128,.14),row)+side*.018, focus);
  vec3 pale = vec3(.85,.892,.912)+vec3(.113,.086,.073)*side;
  pale += row*.036;
  vec3 baseColor = mix(dark,pale,daylight);
  vec3 c = baseColor;
  c += (top*.065 + lip*.078 + .047*beam(drift+.33,45.))*vec3(.85,.93,1.);
  c += vec3(.9,.94,1.)*(.073*glow+.32*glimmer);
  vec3 spectrum = vec3(beam(stripe-.007,6600.),beam(stripe,5900.),beam(stripe+.009,5200.));
  // Keep refraction strongest at the rim, away from the gauges and report text.
  float reflection = mix(1.,.24+.76*exp(depth/.055),focus);
  c += reflection * (.012+.139*focus) * spectrum * vec3(.34,.89,.96);
  c += reflection * beam(stripe,180.)*vec3(.0,.071,.08);
  c -= daylight*(reflection*.17*beam(stripe,265.)+.09*lip)*vec3(1.,.48,.22);
  // Subpixel reflections across the polished lip, independent of bevel tessellation.
  float glint = pow(.5+.5*sin(18.*drift+uv.y*3.+t),7.);
  float flare = beam(stripe,1350.)*focus;
  float line = beam((d+.95*aa)/aa, .93);
  float inner = beam((depth+.0057)*viewport.x/(aa+.0006*viewport.x),1.4);
  vec3 highlight = mix(vec3(1.,.965,.925),aqua,beam(stripe,95.));
  c += (1.-daylight)*highlight*((.48+glint*.83)*line+flare*lip*.64);
  c += ((.18+.52*glint)*inner-.135*lip)*(1.-row)*highlight;
  c += (1.-daylight)*glint*top*vec3(.2,.205,.21);
  c -= daylight*(.23+.11*glint)*line*vec3(1.,.73,.55);
  c = mix(baseColor, c, .42);
  float grain = fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))));
  c += (grain-.5)*.017;
  float alpha = mask*(.91+.07*lip);
  vec3 shadowColor=mix(vec3(.002,.006,.011),vec3(.09,.21,.27),daylight);
  shade *= 1.-.72*daylight;
  color = vec4(c*alpha+shadowColor*shade,alpha+shade)*opacity;
}
`;

export function makeGlass(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl2', {
    failIfMajorPerformanceCaveat: true,
    alpha: true,
    antialias: true,
    depth: false,
    powerPreference: 'low-power',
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
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const viewport = uniform('viewport'),
    lens = uniform('lens'),
    light = uniform('daylight');
  const time = uniform('time'),
    focus = uniform('focus'),
    opacity = uniform('opacity');
  const size = uniform('size'),
    radius = uniform('radius'),
    depth = uniform('thickness');
  const model = uniform('model'),
    rim = uniform('rim');
  return {
    resize(width: number, height: number, distance: number) {
      const ratio = Math.min(2, 1120 / width);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(viewport, width, height);
      gl.uniform1f(lens, distance);
    },
    begin(seconds: number, report: number, isLight: boolean) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(light, isLight ? 1 : 0);
      gl.uniform1f(time, seconds);
      gl.uniform1f(focus, report);
    },
    pane(
      transform: DOMMatrix,
      w: number,
      h: number,
      round: number,
      thickness: number,
      alpha: number
    ) {
      gl.uniformMatrix4fv(model, false, transform.toFloat32Array());
      gl.uniform2f(size, w, h);
      gl.uniform1f(radius, round);
      gl.uniform1f(depth, thickness);
      gl.uniform1f(opacity, alpha);
      gl.uniform1i(rim, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.uniform1i(rim, 1);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 130, 8);
    },
    dispose() {
      gl.deleteProgram(program);
    },
  };
}
