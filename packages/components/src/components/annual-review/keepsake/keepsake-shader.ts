/**
 * A stack of clear sheets cast into one block, traced rather than faked: one ray per
 * pixel meets every sheet at its own depth, so parallax, the edges and the reflections
 * agree. The painting reaches the edge and colours the sides of the block.
 * Lengths are card widths. x runs right, y down, z towards the reader.
 */
export const KEEPSAKE_FRAGMENT = `#version 300 es
precision highp float;in vec2 vv;out vec4 o;
uniform sampler2D Painting,Days,Jelly,Boats,Words,Breath,Water;
uniform mat3 R;uniform vec2 view,centre,nudge,lens,aside;uniform vec4 puff;uniform float T,eyeAt,focus,gleam,glare;
const vec2 H=vec2(.5,.71);const float ROUND=.052;
float h(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float plate(vec2 p,vec2 b,float r){vec2 q=abs(p)-b+r;return length(max(q,0.))+min(max(q.x,q.y),0.)-r;}

/* What stands around the card: a window with six panes, a lamp, and a dim room.
   "aside" moves all of it, as a photographer turns a glossy thing away from the window.
   "glare" puts out the window and the lamp, and leaves the room. */
vec3 dim(vec2 q){return vec3(.36,.43,.52)*(.5-.35*q.y);}
vec3 crisp(vec2 q){
 vec2 w=(q-vec2(-.36,-.34))/vec2(.21,.29);w.x+=w.y*.10;
 float glass=smoothstep(1.05,.95,abs(w.x))*smoothstep(1.04,.96,abs(w.y));
 glass*=smoothstep(.035,.075,abs(w.x))*smoothstep(.03,.06,abs(w.y-.34))*smoothstep(.03,.06,abs(w.y+.34));
 float around=exp(-dot(w,w)*.55);
 vec2 l=(q-vec2(.56,.10))/vec2(.055,.50);float lamp=smoothstep(1.,.55,length(vec2(l.x,max(0.,abs(l.y)-.85)*7.)))*smoothstep(1.02,.8,abs(l.y));
 return (vec3(1.,.97,.90)*glass*(5.4-1.1*w.y)*gleam+vec3(.80,.90,1.)*around*.55+vec3(1.,.83,.62)*lamp*2.6)*glare+dim(q);}
/* The same room scattered by droplets: each light keeps its strength and loses its shape. */
float spread(float x,float reach,float s){return .5*(tanh((x+reach)/s)-tanh((x-reach)/s));}
vec3 scattered(vec2 q,float s){vec2 w=(q-vec2(-.36,-.34))/vec2(.21,.29),l=(q-vec2(.56,.10))/vec2(.055,.50);w.x+=w.y*.10;
 float glass=.90*spread(w.x,1.,s/.21)*spread(w.y,1.,s/.29);
 vec2 wide=1.+1.1*vec2(s*s)/vec2(.0441,.0841);float around=exp(-dot(w*w,.55/wide))/sqrt(wide.x*wide.y);
 float lamp=spread(l.x,.78,s/.055)*spread(l.y,.92,s/.50);
 return (vec3(1.,.97,.90)*glass*(5.4-1.1*clamp(w.y,-1.,1.))*gleam+vec3(.80,.90,1.)*around*.55+vec3(1.,.83,.62)*lamp*2.6)*glare+dim(q);}
/* How clouded the front sheet is here. Whatever shines on or through it is seen this softly. */
float clouded=0.;
vec3 room(vec3 d,float cloud){vec2 q=d.xy/max(d.z,.25)+aside;float soft=smoothstep(0.,.30,cloud);
 if(soft<=0.)return crisp(q);vec3 l=scattered(q,.05+.17*cloud);return soft<1.?mix(crisp(q),l,soft):l;}

float fresnel(vec3 d,vec3 m){return .042+.958*pow(1.-clamp(dot(-d,m),0.,1.),5.);}
/* No sheet is perfectly flat, so each one bends the same window a little differently. */
vec3 bent(vec2 p,float bend,float seed){return normalize(vec3(p*bend+(vec2(n(p*3.1+seed),n(p*2.7+seed+9.))-.5)*.05,1.));}

/* The painting's colour nearest to this side of the block. */
vec3 tint=vec3(.3);
vec2 inward(vec2 p){float s=plate(p,H-.004,ROUND);if(s<=0.)return p;
 return p-s*normalize(vec2(plate(p+vec2(.002,0),H,ROUND)-plate(p-vec2(.002,0),H,ROUND),plate(p+vec2(0,.002),H,ROUND)-plate(p-vec2(0,.002),H,ROUND))+1e-5);}
void light(inout vec4 c,vec3 l){float a=clamp(max(l.r,max(l.g,l.b)),0.,1.);c.rgb=c.rgb+l*(1.-c.rgb*.55);c.a=c.a+(1.-c.a)*a;}
void over(inout vec4 c,vec4 s){c=s+c*(1.-s.a);}

/* One clear sheet: a line of light where it ends, in the painting's colour, and its reflection. */
void sheet(inout vec4 c,vec2 p,vec3 d,float aa,float shine,float bend,float seed){
 float s=plate(p,H,ROUND),in_=smoothstep(aa,-aa,s);if(in_<=0.)return;
 vec2 e=normalize(vec2(plate(p+vec2(.002,0),H,ROUND)-plate(p-vec2(.002,0),H,ROUND),plate(p+vec2(0,.002),H,ROUND)-plate(p-vec2(0,.002),H,ROUND))+1e-5);
 float lit=.30+.70*pow(max(0.,dot(e,normalize(vec2(-.62,-.78)))),2.)+.35*pow(max(0.,dot(e,normalize(vec2(.7,.7)))),6.);
 float rim=smoothstep(-.0085-aa,-.0045,s)*in_,inner=smoothstep(-.021,-.010,s)*(1.-rim)*in_;
 light(c,tint*(rim*.42+inner*.08)*lit);
 vec3 m=bent(p,bend,seed);light(c,room(R*reflect(d,m),clouded)*fresnel(d,m)*shine*in_);}

vec2 swim(vec2 v){float t=T*1.9,ph=sin(t),rim=.26;vec2 u=vec2((v.x-.5)*1.5+.5,(v.y-.18)*1.5+.12);
 float s=max(0.,u.y-rim),in_=smoothstep(rim+.02,rim-.06,u.y);
 float sq=1.+.075*ph*mix(1.,exp(-s*5.),1.-in_)*smoothstep(.04,.20,u.y);u.x=.5+(u.x-.5)*sq;u.y=.06+(u.y-.06)*(1.-.055*ph*in_);
 float g=max(0.,u.y-rim);u.x+=g*(.085*sin(g*11.-t*.95+u.x*3.)+.035*sin(g*23.-t*1.6+u.x*14.));u.y+=g*.05*sin(t*.95+u.x*5.);return u;}
vec4 jelly(vec2 p,float b){vec2 u=swim((p-vec2(.035,.115+.012*sin(T*.7)))/1.22+.5);vec2 e=min(u,1.-u);return texture(Jelly,u,b)*smoothstep(0.,.03,min(e.x,e.y));}
vec2 onCard(vec2 p){return p/(2.*H)+.5;}
vec4 boats(vec2 p,float b){vec2 u=onCard(p);u.y+=.0045*sin(T*1.1+floor(u.x*3.)*2.1);return texture(Boats,u,b);}

void main(){
 /* A look through one part of the lens. All of them meet at the depth in focus, and each pixel
    turns the lens its own way, so what is out of focus is soft and not doubled. */
 vec3 eye=vec3(centre,eyeAt),ray=vec3((vv+nudge-.5)*2.*view+centre,0.)-eye,sharp=eye+ray*((focus-eyeAt)/ray.z);
 float spin=6.2832*fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
 eye.xy+=mat2(cos(spin),-sin(spin),sin(spin),cos(spin))*lens;
 vec3 d=normalize((sharp-eye)*R),e=eye*R;
 #define AT(depth) (e.xy+d.xy*(((depth)-e.z)/d.z))
 vec2 p=AT(0.);float aa=fwidth(p.x)*.8,front=smoothstep(aa,-aa,plate(p,H,ROUND));vec2 u=onCard(p);

 /* Water first: it decides what the rest is seen through. */
 vec4 bead=texture(Water,u)*front;float wet=smoothstep(.35,.75,bead.a);vec2 lens=(bead.rg*2.-1.)*wet;
 float raw=texture(Breath,u).r;vec2 st=vec2(1./128.,1./182.);
 vec2 slope=vec2(texture(Breath,u+vec2(st.x,0.)).r-texture(Breath,u-vec2(st.x,0.)).r,texture(Breath,u+vec2(0.,st.y)).r-texture(Breath,u-vec2(0.,st.y)).r);
 float wisp=(n(p*8.5+1.3)*.65+n(p*21.+5.7)*.35)-.5;
 float f=clamp(raw+wisp*.26*sin(raw*3.14159),0.,1.);
 f*=(.84+.24*n(p*7.)-.09*n(p*46.))*front*(1.-wet);f=clamp(f,0.,1.);clouded=f;
 float b=f*4.8;vec2 k=-lens*.085+slope*.006*(1.-f);

 vec4 c=vec4(0.);
 {vec2 s=AT(-.46)-vec2(.02,.07);float a=.46*pow(smoothstep(.20,-.30,plate(s,H,.1)),1.6);c=vec4(vec3(.05,.07,.13)*a,a);}
 {vec2 s=AT(-.21)-vec2(.005,.012);float a=.34*smoothstep(.035,-.03,plate(s,H,ROUND));over(c,vec4(vec3(.05,.07,.13)*a,a));}

 /* The block is wherever the ray passes through it, from the front sheet to the last. */
 float slab=1e3;for(int i=0;i<=8;i++)slab=min(slab,plate(AT(-.170*float(i)/8.),H,ROUND));
 /* The painting lies on the last sheet; past its edge the ray meets a side, dyed right through. */
 {vec2 q=AT(-.170);vec2 r=inward(q+k*1.5);float a=smoothstep(aa,-aa,slab);
  float side=smoothstep(-aa,aa,plate(q,H,ROUND));vec2 beyond=q-inward(q);
  tint=texture(Painting,onCard(inward(q)),5.).rgb*1.2+.012;
  vec3 g=texture(Painting,onCard(r),b).rgb;
  vec2 fall=vec2(.030,.052);float shade=jelly(r-fall*1.5,3.6+b).a*.55+texture(Days,onCard(r-fall*.8),3.4+b).a*.34+boats(r-fall*1.9,3.6+b).a*.40;
  g*=1.-clamp(shade,0.,.72);g*=1.-.50*smoothstep(.12,.70,q.y)-.10*smoothstep(-.4,-.71,q.y);
  g+=vec3(.20,.50,.62)*jelly(r,5.2).a*.16;
  /* Light runs along the sides and gathers where they face it. */
  float facing=.5+.5*dot(normalize(beyond+1e-5),normalize(vec2(-.6,-.8)));
  vec3 wall=mix(g,tint*.8,.7)*mix(.55,1.15,facing)*(.95+.05*sin(length(beyond)*420.));
  g=mix(g,wall,side);
  over(c,vec4(g*a,a));vec3 m=bent(q,.16,3.);light(c,room(R*reflect(d,m),clouded)*fresnel(d,m)*.30*a);}

 /* The days, in foil that turns with the light. */
 {vec2 q=AT(-.112);sheet(c,q,d,aa,.34,.20,5.);vec2 r=q+k*1.1;float a=texture(Days,onCard(r),b).a;
  vec3 m=bent(q,.30,5.),w=R*reflect(d,m);float at=w.x*1.5+w.y*1.1+r.x*.55-r.y*.35+n(r*2.3)*.30;
  vec3 film=.5+.5*cos(6.2832*(at+vec3(.0,.33,.62)));vec3 foil=mix(vec3(.90,.93,.96),film*vec3(.86,1.,1.05)+.12,.32);
  foil*=.80+.16*n(r*vec2(5.,60.))+dot(room(w,clouded),vec3(.33))*.10;
  float bevel=texture(Days,onCard(r)+vec2(.0022,.0024),b).a-texture(Days,onCard(r)-vec2(.0022,.0024),b).a;foil+=clamp(bevel,-.5,.6)*.42;
  a*=.94-.34*jelly(r-vec2(.012,.03),3.4+b).a;over(c,vec4(clamp(foil,0.,1.2)*a,a));}

 {vec2 q=AT(-.060);sheet(c,q,d,aa,.42,.26,7.);vec2 r=q+k*.7;vec4 j=jelly(r,b);float lum=dot(j.rgb,vec3(.3,.59,.11));
  j.rgb=mix(vec3(lum),j.rgb,1.05)*1.16;float glow=pow(clamp(1.-length((r-vec2(.03,-.17))/vec2(.44,.36)),0.,1.),2.4);
  light(c,vec3(.30,.66,.84)*glow*.22*smoothstep(aa,-aa,plate(q,H,ROUND)));
  over(c,vec4(j.rgb,j.a)*.97);}

 {vec2 q=AT(-.026);sheet(c,q,d,aa,.55,.32,11.);over(c,boats(q+k*.4,b));}

 /* The front sheet: its print, the breath on it, the beads, and the clearest reflection. */
 {vec4 w=texture(Words,onCard(p+k*.12),b*.8);over(c,w*front);}
 {vec3 m=bent(p,.36,13.);vec3 seen=room(R*reflect(d,m),clouded);float day=dot(room(R*reflect(d,bent(p,.9,1.)),1.),vec3(.2));
  float mist=f*(.54+.10*(n(p*330.)-.5)+.06*(n(p*150.)-.5)+.10*(n(p*3.+4.)-.5));
  float edgeGlow=4.*f*(1.-f)*(.06+.04*n(p*95.));
  vec3 pale=vec3(.84,.91,.96)*(.86+.24*day+.12*(.5-u.y));
  over(c,vec4(pale*(mist+edgeGlow),clamp(mist+edgeGlow*.65,0.,1.)));
  float ridge=length(slope)*(1.-f)*front;light(c,vec3(.86,.95,1.)*ridge*.13*max(0.,dot(normalize(slope+1e-5),normalize(vec2(.5,.85)))));
  float away=length(lens);c.rgb*=1.-.42*smoothstep(.50,1.,away)*wet;
  vec3 dn=normalize(vec3(lens,.55));light(c,(vec3(1.,.98,.93)*pow(max(0.,dot(dn,normalize(vec3(-.52,-.62,.62)))),34.)*1.1+vec3(.7,.88,1.)*pow(max(0.,dot(dn,normalize(vec3(.50,.74,.50)))),9.)*.34)*wet);
  sheet(c,p,d,aa,0.,0.,0.);light(c,seen*fresnel(d,m)*(1.-.80*f)*(1.-wet)*1.15*front);}
 if(puff.w>.001){
  vec2 ap=AT(.032);float r=max(puff.z,.08);
  float nearCard=smoothstep(.16,-.04,plate(ap,H,ROUND));
  float sw1=n(ap*5.2-vec2(0.,T*1.05))*.62+n(ap*11.5+vec2(T*.45,-T*1.65))*.38;
  float sw2=n(ap*6.8+vec2(3.1,-T*1.2));
  vec2 dp=(ap-puff.xy)/r+(vec2(sw1,sw2)-.5)*.46;
  float cloud=smoothstep(1.12,.06,length(dp))*(.52+.68*sw1)*puff.w*.19*nearCard;
  over(c,vec4(vec3(.89,.95,1.)*cloud,cloud));}
 c.rgb+=(h(gl_FragCoord.xy)-.5)/255.*c.a;o=vec4(min(c.rgb,vec3(c.a)),c.a);}`;
