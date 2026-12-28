import { linkProgram } from './landing-webgl';

// Each instance is one strip of a parametric surface.
const vertex = `#version 300 es
precision highp float;
uniform float swim;
uniform float reaction;
uniform vec2 size;
uniform vec2 centre;
uniform float radius;
uniform vec4 path;
uniform vec4 stroke; // crown, skirt, margin and trailing contraction
uniform highp int part;
uniform vec2 grid;
uniform float resolution;
uniform float strandCount;
out vec3 position;
out vec3 normal;
out vec2 uv;
out float variation;
const float tau = 6.2831853;

// The bell is the densest mesh. Differentiate its radius and height in
// (u, angle) alongside position instead of evaluating the shell three times.
vec3 bell(float u, float a, float t, out vec3 n) {
  float phase = t*2.18;
  // Delayed samples form a travelling bend. The skirt can flare on
  // contraction and curl inward during refill at the same crown height.
  float u2 = u*u;
  float pulse = mix(stroke.x,stroke.y,u2) + (stroke.z-stroke.y)*u2*u2;
  float dp = 2.*u*(stroke.y-stroke.x)+4.*u*u2*(stroke.z-stroke.y);
  float width = .96+.18*pulse-.145*reaction;
  float height = .84-.15*pulse+.1*reaction;
  float polar = u*(1.62-.18*pulse);
  float polarU = 1.62-.18*(pulse+u*dp);
  float angle = 18.*a+.39*sin(6.*a+phase)+.58*sin(5.*u-phase);
  float wave = cos(angle);
  float waveU = -sin(angle)*2.9*cos(5.*u-phase);
  float waveA = -sin(angle)*(18.+2.34*cos(6.*a+phase));
  float fold = 1.+.018*wave*u*u+.013*sin(5.*a+t)*u;
  float swell = 4.*a+.9*sin(.73*t)-phase;
  float rim = .033*wave+.014*cos(9.*a)+.042*sin(swell);
  float u6 = u*u*u*u*u*u;
  float r = width*sin(polar)*fold;
  float h = height*cos(polar)+rim*u6*u;
  float ru = (.18*dp*sin(polar)+width*cos(polar)*polarU)*fold
    +width*sin(polar)*(.018*u*(waveU*u+2.*wave)+.013*sin(5.*a+t));
  float ra = width*sin(polar)*(.018*waveA*u*u+.065*cos(5.*a+t)*u);
  float hu = -.15*dp*cos(polar)-height*sin(polar)*polarU+u6*(7.*rim+.033*waveU*u);
  float ha = (.033*waveA-.126*sin(9.*a)+.168*cos(swell))*u6*u;
  vec3 radial = vec3(cos(a),0.,sin(a));
  vec3 du = ru*radial+vec3(0.,hu,0.);
  vec3 da = ra*radial+vec3(-r*sin(a),ha,r*cos(a));
  n = u == 0. ? vec3(0.,-1.,0.) : normalize(cross(du,da));
  return radial*r+vec3(0.,h,0.);
}

vec3 surface(int kind, float strand, float u, float v, float t) {
  float phase = t*2.18;
  float a = tau*v;
  float pulse = mix(stroke.x,stroke.y,u);
  float width = .96+.132*pulse-.145*reaction;
  if (kind == 1) {
    // Lobed inner body suspended beneath the transparent shell.
    float b = (u-.5)*3.14159;
    float lobes = .91+.09*cos(8.*a+sin(4.*b+t))+.028*cos(15.*a+b);
    float r = (.47+.047*sin(5.*a+3.*b))*cos(b)*lobes*width;
    return vec3(r*cos(a),.22+.243*sin(b)*mix(1.,lobes,cos(b))-.044*pulse+.046*cos(6.*a)*cos(b),r*sin(a));
  }
  bool arm = kind == 2;
  a = strand*tau/strandCount;
  float seed = sin(39.73*strand);
  float d = u*(arm ? 2.37+.38*seed : 3.2+.74*seed);
  float drift = t*1.15-d*(2.5+.33*seed);
  float edgePulse = stroke.z;
  float edgeWave = cos(18.*a+.39*sin(6.*a+phase)+.58*sin(5.-phase));
  float edgePolar = 1.62-.18*edgePulse;
  float lag = smoothstep(0.,.85,d);
  float trailPulse = mix(edgePulse,stroke.w,lag);
  trailPulse = mix(trailPulse,cos(phase-2.95-1.75*(d-.85)),smoothstep(.85,2.,d));
  float fan = arm ? .25 : (.96+.18*trailPulse-.145*reaction*exp(-d*2.))*sin(edgePolar)
                        *(1.+.018*edgeWave+.013*sin(5.*a+t));
  float r = fan*(.63+.37*exp(-d*2.))+.12*sin(drift+a*2.)*min(d,1.);
  vec3 p = vec3(r*cos(a),-d,r*sin(a));
  p.x += .14*d*sin(drift*.56+a*.24)+.09*d*seed + .065*sin(drift*2.+a)*u;
  p.z += .19*d*sin(drift*.68+a);
  // A contraction sends a delayed wave down the trailing arms.
  p.y += .12*(trailPulse-edgePulse)+.07*lag*sin(phase-d*1.8);
  if (arm) {
    float twist = a+d*2.3+.58*sin(4.*d-t+a);
    float fold = d*10.+1.4*sin(6.*d-t+a)+a;
    float edge = (v-.5)*2.;
    float spread = (.145+.035*sin(6.*d+a-t))*(1.-.65*u*u);
    p.xz += spread*edge*vec2(cos(twist),sin(twist));
    p.xz += edge*edge*.057*cos(fold)*vec2(-sin(twist),cos(twist));
    p.y += .046*sin(fold)*edge*edge+.12;
  } else {
    float rim = .033*edgeWave+.014*cos(9.*a)+.042*sin(4.*a+.9*sin(.73*t)-phase);
    p.y += ((.84-.15*edgePulse+.1*reaction)*cos(edgePolar)+rim)*(1.-.75*lag);
    p.x += smoothstep(0.,.25,d)*(.014*sin(17.*d+3.*sin(8.*d+t)+a+t)+.005*sin(49.*d+phase+a));
    p.x += (v-.5)*max(.014,3.2/(resolution*radius));
  }
  return p;
}

// Horizontal travel, vertical rise, arc height and progress for this pass.
vec2 headingAt(float progress) {
  float pi = tau*.5;
  return normalize(size*vec2(path.x,path.y+path.z*pi*cos(pi*progress)));
}

void main(){
  float t = swim;
  float row = float(gl_InstanceID);
  float strand = floor(row/grid.y);
  uv = vec2(float(gl_VertexID/2)/grid.x,(mod(row,grid.y)+float(gl_VertexID%2))/grid.y);
  vec3 p;
  normal = vec3(0.);
  if(part == 0) p = bell(uv.x,tau*uv.y,t,normal);
  else p = surface(part,strand,uv.x,uv.y,t);
  float pitch = -.22+.13*sin(.78*t)+.06*(stroke.y-stroke.x);

  // The bell points along the path in screen pixels. Trailing arms still
  // follow the earlier heading when the animal changes course.
  float trail = part >= 2 ? max(0.,-p.y)*smoothstep(0.,.1,uv.x)*radius/(abs(path.x)*size.x) : 0.;
  vec2 heading = headingAt(path.w-.5*trail);
  mat2 turn = mat2(heading.y,-heading.x,heading.x,heading.y);
  mat2 side = mat2(cos(pitch),-sin(pitch),sin(pitch),cos(pitch));
  if (part == 1) {
    // Interpolate surface normals across facets to keep highlights smooth.
    float u = clamp(uv.x,.001,.999);
    // Reuse the vertex except at the poles where the tangent collapses.
    vec3 origin = p;
    if (u != uv.x) origin = surface(part,strand,u,uv.y,t);
    vec3 du = surface(part,strand,u+.0005,uv.y,t)-origin;
    vec3 dv = surface(part,strand,u,uv.y+.0005,t)-origin;
    normal = normalize(cross(du,dv));
  }
  if (part < 2) {
    normal.yz = side*normal.yz;
    normal.xy = turn*normal.xy;
  }
  // Anchor the path near the crown so refilling doesn't pull it backwards.
  p.y += (.15*stroke.x-.1*reaction)*.85;
  p.yz = side*p.yz;
  p.xy = turn*p.xy;
  position = p;
  variation = sin(strand*37.1);
  vec2 pos = centre + p.xy*radius/size;
  gl_Position = vec4(pos*2.-1.,0.,1.);
}`;

const fragment = `#version 300 es
precision highp float;
uniform float swim;
uniform float fade;
uniform float reaction;
uniform vec4 impact; // click in framebuffer pixels, wave radius and strength
uniform bool light;
uniform float radius;
uniform float resolution;

uniform highp int part;
in vec3 position;
in vec3 normal;
in vec2 uv;
in float variation;
out vec4 color;
const float tau = 6.2831853;

// Give the front a fine, rippling filament and a wider spectral afterglow.
// Only the bell, inner ring, arms and filaments receive the pulse.
vec4 causticPulse(){
  vec2 offset = gl_FragCoord.xy-impact.xy;
  float scale = radius*resolution;
  float phase = impact.z/scale;
  float a = atan(offset.y,offset.x);
  float flow = sin(5.*a-4.*phase)+.5*sin(9.*a+6.*phase);
  float d = (length(offset)-impact.z)/scale;
  float spread = smoothstep(0.,.62,phase);
  d += spread*(.043*flow+.012*sin(17.*a+flow*2.));
  float hue = a+phase*2.6+flow*.38+d*13.;
  vec3 neon = .5+.5*cos(hue+vec3(0.,-2.08,2.08));
  neon = smoothstep(.19,.86,neon);
  float core = exp(-abs(d)*86.);
  float echo = exp(-abs(d+.083*spread+.027*sin(7.*a-phase*5.)*spread)*55.);
  float halo = exp(-abs(d)*8.);
  float strength = (.8+.2*cos(3.*a+phase*4.+flow))*impact.w;
  vec3 rgb = neon + vec3(.55,.72,.85)*core;
  return vec4(rgb,strength*(core+.52*echo+.4*halo));
}

void main(){
  float t = swim;
  vec3 blue = light ? vec3(.10,.31,.73) : vec3(.18,.40,.91);
  vec3 ice = light ? vec3(.04,.65,.64) : vec3(.24,.93,.79);
  vec3 indigo = light ? vec3(.12,.19,.57) : vec3(.18,.25,.78);
  vec3 c;
  float alpha;
  if(part==3){
    float aa = clamp(.5*fwidth(uv.y),.08,.25);
    float line = 1.-smoothstep(.25-aa,.25+aa,abs(uv.y-.5));
    float glint = pow(.5+.5*cos(8.*uv.x-2.18*t+variation*2.),10.);
    c = mix(mix(indigo,ice,.5+.5*variation),vec3(.55,1.,.95),glint);
    alpha = line*(.39+.31*glint)*(1.-smoothstep(.48,1.,uv.x));
  } else {
    vec3 n = part < 2 ? normalize(normal) : normalize(cross(dFdx(position),dFdy(position)));
    if(n.z<0.) n = -n;
    float fresnel = pow(1.-abs(n.z),2.);
    float shine = pow(abs(dot(n,normalize(vec3(-.38,.59,.72)))),24.);
    float u = uv.x;
    float a = tau*uv.y;
    float interference = n.x*3.+n.y*4.+position.y*2.+.7*sin(t+position.x*5.);
    vec3 spectrum = mix(ice,vec3(.53,.91,1.),.5+.5*cos(interference*2.));
    float flash = pow(.5+.5*cos(interference+1.7*t),12.);
    if(part==0){
      float canal = cos(18.*a+.39*sin(6.*a+t*2.18)+.58*sin(5.*u-t*2.18));
      float rib = smoothstep(.90,1.,canal)*u;
      float rim = smoothstep(.967,1.,u);
      float gleam = flash*(.14+fresnel+rib+.53*rim);
      c = mix(blue,ice,smoothstep(-.75,.95,position.x+.27*cos(5.*a+u*3.)));
      c = mix(c,spectrum,min(.95,gleam*1.6));
      c += .52*shine+.31*fresnel+.28*rim;
      alpha = .14+.34*fresnel+.12*rib+.22*rim+.22*shine+.46*gleam;
    } else if(part==1){
      c = mix(indigo,blue,.5+.5*cos(a*8.+u*4.))*.75 + ice*(.52*fresnel+.4*shine);
      alpha = .54+.17*fresnel;
    } else {
      float hem = smoothstep(.83,1.,abs(uv.y*2.-1.));
      c = mix(indigo,ice,.5+.45*sin(variation*7.+u*9.-t));
      c += .45*hem+.32*fresnel;
      float flow = pow(.5+.5*cos(8.*u-2.18*t+variation*2.),8.);
      c = mix(c,spectrum,flow*.68);
      alpha = (.17+.19*flow+.18*fresnel+.26*hem+.13*shine)*(1.-smoothstep(.61,1.,u));
    }
  }
  // Fine bioluminescent flecks stay fixed in surface space.
  if(part < 2) {
    vec2 cell = uv*vec2(70.,200.);
    vec3 h = fract(floor(cell).xyx*vec3(.1031,.1030,.0973));
    h += dot(h,h.yzx+33.33);
    float seed = fract((h.x+h.y)*h.z);
    // Fade subpixel flecks where the translucent surface turns edge-on.
    vec2 footprint = fwidth(cell);
    float dust = smoothstep(.88,1.,seed)*(1.-smoothstep(.02,.31,length(fract(cell)-.5)));
    dust *= 1.-smoothstep(.5,1.5,max(footprint.x,footprint.y));
    dust *= .64+.36*sin(t*2.+seed*167.);
    c += dust*.84;
    alpha += dust*.65;
  }
  alpha = clamp(alpha,0.,1.)*fade;
  c += reaction*vec3(.06,.18,.15);
  if (impact.w > 0.) {
    float distanceToFront = abs(length(gl_FragCoord.xy-impact.xy)-impact.z);
    if (distanceToFront < .38*radius*resolution) {
      vec4 wave = causticPulse();
      c = mix(c,wave.rgb,min(1.,wave.a*2.3));
      alpha = min(1.,alpha*(1.+wave.a*3.));
    }
  }
  color = vec4(c*alpha,alpha);
}`;

const waterVertex = `#version 300 es
precision highp float;
uniform float time;
uniform float swim;
uniform float fade;
uniform float reaction;
uniform vec2 size;
uniform vec2 centre;
uniform float radius;
uniform vec2 axis;
uniform highp int part;
uniform float resolution;
out vec2 uv;
out float variation;

// A handful of soft light shafts and one moving halo. Only shade the area
// covered by each strip instead of ray marching across the entire viewport.
void shaft() {
  float i = float(gl_InstanceID);
  vec2 corner = vec2(gl_VertexID%2,gl_VertexID/2);
  uv = corner;
  vec2 pos;
  if(gl_InstanceID == 0){
    pos = centre + (corner-.5)*3.8*radius/size;
    variation = -1.;
  }else{
    float y = corner.y;
    float x = .49+.35*sin(2.42*i)+.028*sin(.36*time+i);
    x += (1.-y)*(.44*(x-.5)+.065*sin(i+.21*time));
    x += (corner.x-.5)*(.14+.21*(1.-y)+.065*cos(i*2.));
    pos = vec2(x,y);
    variation = .68+.31*sin(.63*time+i*4.);
  }
  gl_Position = vec4(pos*2.-1.,0.,1.);
}

void plankton(vec2 axis, float phase){
  float id = float(gl_VertexID)+1.;
  vec3 seed = fract(vec3(id)*vec3(.1031,.1030,.0973));
  seed += dot(seed,seed.yzx+33.33);
  seed = fract((seed.xxy+seed.yzz)*seed.zyx);
  float depth = seed.z*seed.z;
  vec2 pos = seed.xy+time*vec2(-2.-5.*depth,3.+8.*depth)/size;
  pos = fract(pos+.012*sin(seed.yx*51.+time*.43));
  // Displace the flecks sideways around the bell and pull a wake behind it.
  vec2 relative = (pos-centre)*size/radius;
  vec2 side = vec2(-axis.y,axis.x);
  float along = dot(relative,axis);
  float across = dot(relative,side);
  float wake = fade*exp(-.53*along*along-1.6*across*across);
  float swirl = sin(phase+along*2.);
  pos += radius/size*wake*(side*(across*(.82+.68*reaction)+.10*swirl)+axis*(.18-.12*swirl+.28*reaction));
  gl_Position = vec4(pos*2.-1.,0.,1.);
  gl_PointSize = resolution*(1.4+depth*2.8+7.*smoothstep(.91,1.,depth));
  variation = (.20+.38*seed.y+.24*wake)*(.77+.22*sin(time+id))*(1.-.82*depth);
  uv = vec2(depth,wake);
}

void main(){
  if(part==4) shaft();
  else plankton(axis,swim*2.18);
}`;

const waterFragment = `#version 300 es
precision highp float;
uniform float time;
uniform float fade;
uniform bool light;
uniform highp int part;
in vec2 uv;
in float variation;
out vec4 color;
void main(){
  vec3 c;
  float alpha;
  if(part==4){
    c = light ? vec3(.26,.64,.97) : vec3(.28,.66,1.);
    if(variation < 0.){
      float r = length(uv-.5);
      alpha = fade*.23*(1.-smoothstep(.0,.5,r));
    }else{
      float beam = 1.-smoothstep(0.,.50,abs(uv.x-.5));
      float distanceFade = smoothstep(.02,.63,uv.y)*(1.-smoothstep(.56,1.,uv.y));
      alpha = .099*variation*beam*distanceFade;
    }
  } else{
    float r = length(gl_PointCoord-.5);
    c = light ? vec3(.10,.43,.79) : vec3(.67,.91,1.);
    alpha = variation*(1.-smoothstep(.0,.49,r))*(1.+uv.y);
  }
  alpha *= smoothstep(0.,.8,time);
  color = vec4(c*alpha,alpha);
}`;

function createWater(canvas: HTMLCanvasElement, compact: boolean) {
  const gl = canvas.getContext('webgl2', {
    antialias: false,
    depth: false,
    powerPreference: 'low-power',
  });
  if (!gl) return;
  const program = linkProgram(gl, waterVertex, waterFragment);
  if (!program) return;
  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const size = uniform('size'),
    radius = uniform('radius'),
    resolution = uniform('resolution');
  const centre = uniform('centre'),
    axis = uniform('axis'),
    fade = uniform('fade');
  const reaction = uniform('reaction'),
    swim = uniform('swim'),
    time = uniform('time');
  const light = uniform('light'),
    part = uniform('part');
  return {
    resize(width: number, height: number, r: number) {
      // Diffuse beams and tiny points don't need the shell's 3x MSAA buffer.
      const scale = Math.min(devicePixelRatio, 1.25, Math.sqrt(900000 / (width * height)));
      canvas.width = Math.floor(width * scale);
      canvas.height = Math.floor(height * scale);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(size, width, height);
      gl.uniform1f(radius, r);
      gl.uniform1f(resolution, scale);
    },
    track(x: number, y: number, angle: number, opacity: number, phase: number, kick: number) {
      gl.uniform2f(centre, x, y);
      gl.uniform2f(axis, Math.cos(angle), Math.sin(angle));
      gl.uniform1f(fade, opacity);
      gl.uniform1f(swim, phase);
      gl.uniform1f(reaction, kick);
    },
    draw(seconds: number, isLight: boolean) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1i(light, Number(isLight));
      gl.uniform1f(time, seconds);
      gl.uniform1i(part, 4);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, compact ? 5 : 8);
      gl.uniform1i(part, 5);
      gl.drawArrays(gl.POINTS, 0, compact ? 145 : 530);
    },
    dispose() {
      gl.deleteProgram(program);
    },
  };
}

// A gently skewed cosine closes the bell a little faster than it opens.
// It turns smoothly at full extension without holding a fixed shape.
function opening(cycle: number) {
  const angle = cycle * 2 * Math.PI;
  return Math.cos(angle + 0.2 * (1 - Math.cos(angle)));
}

export function mountJellyfish(
  canvas: HTMLCanvasElement,
  compact: boolean,
  background: HTMLCanvasElement,
  onHit: () => void
) {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: true,
    depth: false,
    powerPreference: 'low-power',
  });
  if (!gl) return;
  const program = linkProgram(gl, vertex, fragment);
  if (!program) return;
  gl.useProgram(program);

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const part = gl.getUniformLocation(program, 'part');
  const grid = gl.getUniformLocation(program, 'grid');
  const strands = gl.getUniformLocation(program, 'strandCount');
  const resolution = gl.getUniformLocation(program, 'resolution');
  const surface = (id: number, steps: number, strips: number, count = 1) => {
    gl.uniform1i(part, id);
    gl.uniform2f(grid, steps, strips);
    gl.uniform1f(strands, count);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * (steps + 1), strips * count);
  };
  const light = gl.getUniformLocation(program, 'light');
  const water = createWater(background, compact);
  const size = gl.getUniformLocation(program, 'size');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const swim = gl.getUniformLocation(program, 'swim');
  const centre = gl.getUniformLocation(program, 'centre');
  const radius = gl.getUniformLocation(program, 'radius');
  const path = gl.getUniformLocation(program, 'path');
  const stroke = gl.getUniformLocation(program, 'stroke');
  const fade = gl.getUniformLocation(program, 'fade');
  const reaction = gl.getUniformLocation(program, 'reaction');
  const impact = gl.getUniformLocation(program, 'impact');
  let hitX = 0,
    hitY = 0;
  const section = canvas.parentElement!;
  let width = 0,
    height = 0,
    r = 0;
  let x = 0,
    y = 0,
    heading = 0,
    opacity = 0;
  let elapsed = 0,
    cycle = 0,
    speed = 0.76,
    touched = -10;
  let pass = 0,
    distance = 0.11;
  const interval = 1000 / (compact ? 30 : 60);
  let previous = 0,
    frame = 0,
    nextPass = 0,
    lastBody = -1;
  let visible = false;

  // Use the last drawn bell and trailing body for hit testing. Leave the
  // canvas transparent to scrolling, text selection and download links.
  function onClick(event: MouseEvent) {
    if (!visible || motion.matches || opacity < 0.22) return;
    if (event.target instanceof Element && event.target.closest('a,button,input,summary')) return;
    const box = canvas.getBoundingClientRect();
    const dx = event.clientX - box.left - x;
    const dy = box.bottom - event.clientY - y;
    const along = (dx * Math.cos(heading) + dy * Math.sin(heading)) / r;
    const across = (dy * Math.cos(heading) - dx * Math.sin(heading)) / r;
    if (
      along * along + across * across < 1.16 ||
      (along < 0 && along > -2.4 && Math.abs(across) < 0.85 + 0.18 * along)
    ) {
      onHit();
      // Only the color wave has a cooldown. Count every tap on the moving body.
      if (elapsed - touched < 0.5) return;
      hitX = dx / r;
      hitY = dy / r;
      touched = elapsed;
    }
  }

  const draw = (now: number) => {
    const delta = previous ? now - previous : 0;
    frame = requestAnimationFrame(draw);
    if (!r || (previous && delta < 1000 / 60 - 1)) return;
    previous = now;
    elapsed += Math.min(100, delta) / 1000;
    const isLight = document.documentElement.classList.contains('light');
    if (elapsed >= nextPass && (lastBody < 0 || (elapsed - lastBody) * 1000 >= interval - 1)) {
      const dt = lastBody < 0 ? 0 : elapsed - lastBody;
      lastBody = elapsed;
      drawBody(dt, isLight);
    }
    water?.draw(elapsed, isLight);
  };

  const drawBody = (dt: number, isLight: boolean) => {
    const age = elapsed - touched;
    const kick = age < 1.6 ? (1 - Math.exp(-age * 19)) * Math.exp(-age * 2.45) * 1.5 : 0;
    // First-order drag retains momentum past the squeeze. Integrate at
    // mid-step so a 30 Hz phone and a 60 Hz desktop follow the same beat.
    const period = 3.9 + 0.18 * Math.sin(cycle * 2.3);
    const step = (dt * (1 + kick * 1.4)) / period;
    const angle = (cycle + step * 0.5) * 2 * Math.PI;
    // The current carries the animal even at full extension. A small second
    // harmonic broadens the glide without a distinct second push.
    const drive = 1 + 0.38 * Math.sin(angle) - 0.105 * Math.cos(2 * angle) + kick * 2.5;
    const before = speed;
    speed += (drive - speed) * -Math.expm1(-dt / 0.46);
    cycle += step;
    const swimTime = cycle * ((2 * Math.PI) / 2.18);
    gl.uniform4f(
      stroke,
      opening(cycle),
      opening(cycle - 0.055),
      opening(cycle - 0.105),
      opening(cycle - 0.235)
    );
    const direction = pass % 2 === 0 ? 1 : -1;
    const duration = (compact ? 17.5 : 22) + 1.3 * Math.sin(pass * 2.4);
    const narrow = Math.max(0, Math.min(1, (1.38 - width / height) / 0.66));
    const rise = narrow * 0.52;
    const lift = 0.35 + 0.055 * Math.sin(pass * 1.8);
    const travel = direction * 1.46;
    // Compensate for the path's varying slope, especially on narrow screens.
    // RMS tangent length approximates the pass length without sampling a spline.
    const horizontal = width * travel;
    const vertical = height * rise;
    const arc = height * Math.PI * lift;
    const pace =
      Math.hypot(horizontal, vertical, arc * Math.SQRT1_2) /
      Math.hypot(horizontal, vertical + arc * Math.cos(Math.PI * distance));
    distance += (dt * (before + speed) * 0.5 * pace) / duration;
    const u = Math.min(1, distance);
    x = width * ((direction > 0 ? -0.14 : 1.14) + travel * u);
    y = height * (0.3 - 0.18 * narrow + rise * u + lift * Math.sin(Math.PI * u));
    heading = Math.atan2(vertical + arc * Math.cos(Math.PI * u), horizontal);
    opacity = Math.min(1, elapsed / 1.3, u * 10, (1 - u) * 8);
    gl.clear(gl.COLOR_BUFFER_BIT);
    water?.track(x / width, y / height, heading, opacity, swimTime, kick);
    if (u >= 1) {
      // The water clock continues while the animal rests beyond the edge.
      nextPass = elapsed + (compact ? 5 : 3) + 0.75 * Math.sin(pass * 1.7);
      pass++;
      distance = 0;
      lastBody = -1;
      return;
    }
    gl.uniform1i(light, Number(isLight));
    gl.uniform1f(swim, swimTime);
    gl.uniform1f(fade, opacity);
    gl.uniform1f(reaction, kick);
    const pulse = Math.min(1, age / 1.4);
    const strength = (1 - pulse * pulse) * (1 - pulse * pulse);
    const waveRadius = r * (canvas.width / width) * 3.4 * pulse * (1.4 - 0.4 * pulse);
    gl.uniform4f(
      impact,
      ((x + hitX * r) / width) * canvas.width,
      ((y + hitY * r) / height) * canvas.height,
      waveRadius,
      strength
    );
    gl.uniform2f(centre, x / width, y / height);
    gl.uniform4f(path, travel, rise, lift, u);
    // Render the translucent shell over the filaments and inner ring.
    if (compact) {
      surface(3, 192, 1, 13);
      surface(2, 208, 9, 5);
      surface(1, 26, 96);
      surface(0, 46, 216);
      return;
    }
    surface(3, 196, 1, 26);
    surface(2, 256, 12, 6);
    surface(1, 36, 128);
    surface(0, 64, 288);
  };
  function sync() {
    cancelAnimationFrame(frame);
    previous = 0;
    lastBody = -1;
    if (visible && !document.hidden && !motion.matches) frame = requestAnimationFrame(draw);
  }
  const resize = new ResizeObserver(([entry]) => {
    width = entry.contentRect.width;
    height = entry.contentRect.height;
    if (!width || !height) return;
    // Native 3x on phones. Bound the backing store on large tablets.
    const scale = Math.min(
      devicePixelRatio,
      compact ? 3 : 1.75,
      Math.sqrt((compact ? 3_600_000 : 2000000) / (width * height))
    );
    r = Math.min(
      height * 0.205,
      width * (0.14 + 0.08 * Math.max(0, Math.min(1, (1.38 - width / height) / 0.66)))
    );
    water?.resize(width, height, r);
    gl.uniform1f(radius, r);
    gl.uniform1f(resolution, scale);
    canvas.width = Math.floor(width * scale);
    canvas.height = Math.floor(height * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(size, width, height);
  });
  const view = new IntersectionObserver(
    ([entry]) => {
      visible = entry.intersectionRatio >= 0.18;

      sync();
    },
    { threshold: 0.18 }
  );
  resize.observe(canvas);
  view.observe(canvas);
  section.addEventListener('click', onClick);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  canvas.addEventListener('webglcontextlost', dispose);
  function dispose() {
    water?.dispose();
    section.removeEventListener('click', onClick);
    view.disconnect();
    resize.disconnect();
    cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', sync);
    motion.removeEventListener('change', sync);
    canvas.removeEventListener('webglcontextlost', dispose);
    gl?.deleteProgram(program ?? null);
  }
  return dispose;
}
