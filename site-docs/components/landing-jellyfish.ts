import { linkProgram } from './landing-webgl';

// Each instance is one strip of a parametric surface.
const vertex = `#version 300 es
precision highp float;
uniform float time;
uniform float swim;
uniform float fade;
uniform float reaction;
uniform vec2 size;
uniform vec2 centre;
uniform float radius;
uniform vec4 path;
uniform highp int part;
uniform vec2 grid;
uniform float resolution;
uniform float strandCount;
out vec3 position;
out vec3 normal;
out vec2 uv;
out float variation;
const float tau = 6.2831853;

vec3 surface(int kind, float strand, float u, float v, float t) {
  float phase = t*2.18;
  float a = tau*v;
  float pulse = sin(phase-.9*u);
  float width = .96+.132*pulse-.145*reaction;
  if (kind == 0) {
    // Thick fluted bell. The rim lags the crown during each stroke.
    float polar = u*(1.62-.13*pulse);
    float wave = cos(18.*a+.39*sin(6.*a+phase)+.58*sin(5.*u-phase));
    float r = width*sin(polar)*(1.+.018*wave*u*u+.013*sin(5.*a+t)*u);
    float h = (.87-.12*pulse+.1*reaction)*cos(polar)+(.058*wave+.02*cos(9.*a))*pow(u,7.);
    return vec3(r*cos(a),h,r*sin(a));
  }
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
  float edgePulse = sin(phase-.9);
  float edgeWave = cos(18.*a+.39*sin(6.*a+phase)+.58*sin(5.-phase));
  float edgePolar = 1.62-.13*edgePulse;
  float fan = arm ? .25 : (.96+.132*sin(phase-.9-d*2.)-.145*reaction*exp(-d*2.))*sin(edgePolar)
                        *(1.+.018*edgeWave+.013*sin(5.*a+t));
  float r = fan*(.63+.37*exp(-d*2.))+.12*sin(drift+a*2.)*min(d,1.);
  vec3 p = vec3(r*cos(a),-d,r*sin(a));
  p.x += .14*d*sin(drift*.56+a*.24)+.09*d*seed + .065*sin(drift*2.+a)*u;
  p.z += .19*d*sin(drift*.68+a);
  // A contraction sends a delayed wave down the trailing arms.
  p.y += .10*(sin(phase-.9-d*1.8)-edgePulse);
  if (arm) {
    float twist = a+d*2.3+.58*sin(4.*d-t+a);
    float fold = d*10.+1.4*sin(6.*d-t+a)+a;
    float edge = (v-.5)*2.;
    float spread = (.145+.035*sin(6.*d+a-t))*(1.-.65*u*u);
    p.xz += spread*edge*vec2(cos(twist),sin(twist));
    p.xz += edge*edge*.057*cos(fold)*vec2(-sin(twist),cos(twist));
    p.y += .046*sin(fold)*edge*edge+.12;
  } else {
    p.y += (.87-.12*edgePulse+.1*reaction)*cos(edgePolar)+.058*edgeWave+.02*cos(9.*a);
    p.x += smoothstep(0.,.25,d)*(.014*sin(17.*d+3.*sin(8.*d+t)+a+t)+.005*sin(49.*d+phase+a));
    p.x += (v-.5)*max(.014,1.85/(resolution*min(size.y*.205,size.x*.20)));
  }
  return p;
}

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

// Horizontal travel, vertical rise, arc height and progress for this pass.
vec2 headingAt(float progress) {
  float pi = tau*.5;
  return normalize(size*vec2(path.x,path.y+path.z*pi*cos(pi*progress)));
}

void main(){
  float t = swim;
  float phase = t*2.18;
  if(part==4){ shaft(); return; }
  if(part==5){ plankton(headingAt(path.w),phase); return; }
  float row = float(gl_InstanceID);
  float strand = floor(row/grid.y);
  uv = vec2(float(gl_VertexID/2)/grid.x,(mod(row,grid.y)+float(gl_VertexID%2))/grid.y);
  vec3 p = surface(part,strand,uv.x,uv.y,t);
  float pitch = -.22+.13*sin(.78*t)+.045*sin(phase);

  // The bell points along the path in screen pixels. Trailing arms still
  // follow the earlier heading when the animal changes course.
  float trail = part >= 2 ? max(0.,-p.y)*radius/(abs(path.x)*size.x) : 0.;
  vec2 heading = headingAt(path.w-.5*trail);
  mat2 turn = mat2(heading.y,-heading.x,heading.x,heading.y);
  mat2 side = mat2(cos(pitch),-sin(pitch),sin(pitch),cos(pitch));
  normal = vec3(0.);
  if (part < 2) {
    // Interpolate surface normals across facets to keep highlights smooth.
    float u = clamp(uv.x,.001,.999);
    vec3 origin = surface(part,strand,u,uv.y,t);
    vec3 du = surface(part,strand,u+.0005,uv.y,t)-origin;
    vec3 dv = surface(part,strand,u,uv.y+.0005,t)-origin;
    normal = normalize(cross(du,dv));
    normal.yz = side*normal.yz;
    normal.xy = turn*normal.xy;
  }
  p.yz = side*p.yz;
  p.xy = turn*p.xy;
  position = p;
  variation = sin(strand*37.1);
  vec2 pos = centre + p.xy*radius/size;
  gl_Position = vec4(pos*2.-1.,0.,1.);
}`;

const fragment = `#version 300 es
precision highp float;
uniform float time;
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
  if(part==4){
    c = light ? vec3(.26,.64,.97) : vec3(.28,.66,1.);
    if(variation < 0.){
      float r = length(uv-.5);
      alpha = fade*(.23)*(1.-smoothstep(.0,.5,r));
    }else{
      float beam = 1.-smoothstep(0.,.50,abs(uv.x-.5));
      float distanceFade = smoothstep(.02,.63,uv.y)*(1.-smoothstep(.56,1.,uv.y));
      alpha = .099*variation*beam*distanceFade;
    }
  } else if(part==5){
    float r = length(gl_PointCoord-.5);
    c = light ? vec3(.10,.43,.79) : vec3(.67,.91,1.);
    alpha = variation*(1.-smoothstep(.0,.49,r))*(1.+uv.y);
  } else if(part==3){
    float line = 1.-smoothstep(.02,.5,abs(uv.y-.5));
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
    float dust = smoothstep(.88,1.,seed)*(1.-smoothstep(.02,.31,length(fract(cell)-.5)));
    dust *= .64+.36*sin(t*2.+seed*167.);
    c += dust*.84;
    alpha += dust*.65;
  }
  alpha = clamp(alpha,0.,1.)*(part<4 ? fade : 1.);
  if (part >= 4) {
    alpha *= smoothstep(0.,.8,time);

  }
  if (part<4) c += reaction*vec3(.06,.18,.15);
  if (impact.w > 0. && part < 4) {
    float distanceToFront = abs(length(gl_FragCoord.xy-impact.xy)-impact.z);
    if (distanceToFront < .38*radius*resolution) {
      vec4 wave = causticPulse();
      c = mix(c,wave.rgb,min(1.,wave.a*2.3));
      alpha = min(1.,alpha*(1.+wave.a*3.));
    }
  }
  color = vec4(c*alpha,alpha);
}`;

export function mountJellyfish(canvas: HTMLCanvasElement, compact: boolean) {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: !compact,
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
  const time = gl.getUniformLocation(program, 'time');
  const size = gl.getUniformLocation(program, 'size');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const swim = gl.getUniformLocation(program, 'swim');
  const centre = gl.getUniformLocation(program, 'centre');
  const radius = gl.getUniformLocation(program, 'radius');
  const path = gl.getUniformLocation(program, 'path');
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
    swimTime = 0,
    touched = -10;
  let pass = 0,
    distance = 0.11;
  let interval = 1000 / (compact ? 30 : 60);
  let slowTime = 0,
    previous = 0,
    frame = 0,
    timer = 0;
  let visible = false;

  // Use the last drawn bell and trailing body for hit testing. Leave the
  // canvas transparent to scrolling, text selection and download links.
  function onClick(event: MouseEvent) {
    if (!visible || motion.matches || opacity < 0.22 || elapsed - touched < 0.5) return;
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
      hitX = dx / r;
      hitY = dy / r;
      touched = elapsed;
    }
  }

  const draw = (now: number) => {
    const delta = previous ? now - previous : 0;
    frame = requestAnimationFrame(draw);
    if (!r || (previous && delta < interval - 1)) return;
    previous = now;
    // A slower display or GPU first gets a lower target. Only shut down if
    // the low-cost setting is itself unsustainable.
    if (elapsed > 1) {
      slowTime = Math.max(0, slowTime + (delta > interval * 1.45 ? Math.min(delta, 150) : -delta));
      if (slowTime >= 2000) {
        slowTime = 0;
        if (interval < 49) interval = 1000 / (interval < 20 ? 30 : 20);
        else {
          dispose();
          canvas.width = canvas.height = 1;
          return;
        }
      }
    }
    const dt = Math.min(100, delta) / 1000;
    elapsed += dt;
    const age = elapsed - touched;
    const kick = age < 1.6 ? (1 - Math.exp(-age * 19)) * Math.exp(-age * 2.45) * 1.5 : 0;
    // Integrate thrust without reversing the contraction or the tentacle wave.
    const before = Math.sin(swimTime * 2.18 - 0.9);
    swimTime += dt * (1 + kick * 1.4);
    const stroke = swimTime * 2.18 - 0.9;
    const direction = pass % 2 === 0 ? 1 : -1;
    const duration = (compact ? 16 : 20) + 1.3 * Math.sin(pass * 2.4);
    distance += (dt * (1 + kick * 2.5) - 0.32 * (Math.sin(stroke) - before)) / duration;
    const u = Math.min(1, distance);
    const narrow = Math.max(0, Math.min(1, (1.38 - width / height) / 0.66));
    const rise = narrow * 0.52;
    const lift = 0.35 + 0.055 * Math.sin(pass * 1.8);
    const travel = direction * 1.46;
    x = width * ((direction > 0 ? -0.14 : 1.14) + travel * u);
    y = height * (0.3 - 0.18 * narrow + rise * u + lift * Math.sin(Math.PI * u));
    heading = Math.atan2(height * (rise + lift * Math.PI * Math.cos(Math.PI * u)), width * travel);
    opacity = Math.min(1, elapsed / 1.3, u * 10, (1 - u) * 8);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1i(light, Number(document.documentElement.classList.contains('light')));
    gl.uniform1f(time, elapsed);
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
    gl.uniform1i(part, 4);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, compact ? 5 : 8);
    gl.uniform1i(part, 5);
    gl.drawArrays(gl.POINTS, 0, compact ? 145 : 530);
    // Rest beyond the edge with no RAF or GPU work, then enter from that
    // same edge. Keep the water clock and stroke phase continuous.
    if (u >= 1) {
      cancelAnimationFrame(frame);
      timer = window.setTimeout(
        () => {
          pass++;
          distance = 0;
          timer = 0;
          sync();
        },
        (compact ? 5000 : 3000) + 750 * Math.sin(pass * 1.7)
      );
      return;
    }
    // Render the translucent shell over the filaments and inner ring.
    if (compact) {
      surface(3, 84, 1, 13);
      surface(2, 100, 5, 5);
      surface(1, 14, 48);
      surface(0, 26, 108);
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
    slowTime = 0;
    if (!timer && visible && !document.hidden && !motion.matches)
      frame = requestAnimationFrame(draw);
  }
  const resize = new ResizeObserver(([entry]) => {
    width = entry.contentRect.width;
    height = entry.contentRect.height;
    if (!width || !height) return;
    const scale = Math.min(
      devicePixelRatio,
      compact ? 1.25 : 1.75,
      Math.sqrt((compact ? 300000 : 2000000) / (width * height))
    );
    r = Math.min(
      height * 0.205,
      width * (0.14 + 0.08 * Math.max(0, Math.min(1, (1.38 - width / height) / 0.66)))
    );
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
    clearTimeout(timer);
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
