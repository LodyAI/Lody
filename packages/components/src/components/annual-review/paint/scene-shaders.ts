export const SCENE_VERTEX = `#version 300 es
in vec2 p;out vec2 vv;void main(){vv=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0,1);}`;

const NOISE = `#version 300 es
precision highp float;in vec2 vv;out vec4 o;uniform float T;
float h(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fb(vec2 p){return n(p)*.5+n(p*2.03+7.)*.3+n(p*4.1+3.)*.2;}
float box(vec2 p,vec4 r,float e){return smoothstep(r.x-e,r.x+e,p.x)*smoothstep(r.z+e,r.z-e,p.x)*smoothstep(r.y-e,r.y+e,p.y)*smoothstep(r.w+e,r.w-e,p.y);}
`;

/** The painted view from the desk. It is only moved, never repainted. */
export const WINDOW_FRAGMENT = `${NOISE}uniform sampler2D A,B,C,D,E;uniform vec4 w,view;uniform float boat,soft,px;
vec4 four(vec2 u,float b){vec4 c=vec4(0.);if(w.x>0.)c+=texture(A,u,b)*w.x;if(w.y>0.)c+=texture(B,u,b)*w.y;if(w.z>0.)c+=texture(C,u,b)*w.z;if(w.w>0.)c+=texture(D,u,b)*w.w;return c;}

void main(){vec2 v=(vv-.5)*view.zw+view.xy;vec2 raw=v;v=vec2(.055)+abs(v-.055);v=.945-abs(.945-v);vec2 u=v;float night=w.w+w.z*.75;
 /* Wind: the tips of the branches move most, and it comes in gusts. */
 float gust=.45+.75*n(vec2(T*.23,3.));
 float br=box(v,vec4(.47,.128,.678,.43),.022)*smoothstep(.70,.50,v.x);
 u+=br*gust*vec2(sin(T*1.1+v.y*9.+v.x*5.),.75*sin(T*1.43+v.x*13.))*.0046;
 float pl=box(v,vec4(.61,.585,.680,.70),.010)*smoothstep(.71,.60,v.y);
 u+=pl*gust*vec2(sin(T*1.25+v.y*12.),.3*sin(T*1.7+v.x*30.))*.0030;
 /* The sea. */
 float sea=box(v,vec4(.405,.474,.690,.522),.006);
 u.x+=sea*(n(vec2(v.y*210.,T*.9))-.5)*.0052;
 vec4 c;if(soft>.02){float r=soft*.0075,b=soft*2.6;c=four(u,b)*.28;for(int i=0;i<6;i++){float an=float(i)*1.0472;c+=four(u+vec2(cos(an),1.5*sin(an))*r,b)*.12;}}else c=four(u,0.);
 float lum=dot(c.rgb,vec3(.3,.59,.11)),open=box(v,vec4(.345,.09,.696,.75),.003);
 float gl=smoothstep(.74,.95,n(vec2(v.x*150.+T*.5,v.y*420.-T*.7))*.62+n(vec2(v.x*60.-T*.35,v.y*260.))*.5);
 c.rgb+=sea*gl*mix(vec3(.17,.18,.18)*(1.-.55*w.x),vec3(.13,.16,.22),night)*c.a;
 /* A paper boat crossing the bay. */
 {float x=mix(.705,.545,boat),y=.512+.0012*sin(T*1.3);vec2 q=(v-vec2(x,y))/vec2(.024,.024*1.5*.72);float a=.05*sin(T*1.1);q=mat2(cos(a),sin(a),-sin(a),cos(a))*q;float e=.045;
  /* Two sides and a point in the middle. */
  float hw=mix(.50,.27,smoothstep(.02,.40,q.y)),hull=smoothstep(e,-e,abs(q.x)-hw)*smoothstep(.0,.05,q.y+abs(q.x)*.34-.10)*smoothstep(.42,.36,q.y);
  float tri=smoothstep(e,-e,abs(q.x)-(q.y+.42)*.40)*smoothstep(.16,.10,q.y);
  vec3 am=w.x*vec3(.93,.76,.70)+w.y*vec3(1.)+w.z*vec3(.52,.62,.72)+w.w*vec3(.40,.47,.64);float k=smoothstep(0.,.08,boat)*smoothstep(1.,.9,boat)*smoothstep(.697,.692,v.x);
  vec3 pap=vec3(.97,.92,.82);c.rgb=mix(c.rgb,pap*am*(q.x<0.?.93:.70),tri*k);c.rgb=mix(c.rgb,pap*am*(q.x<.06?1.:.80),hull*k);
  c.a=max(c.a,max(tri,hull)*k);float sh=smoothstep(.45,.1,abs(q.x))*smoothstep(.38,.46,q.y)*smoothstep(.72,.46,q.y);c.rgb*=1.-sh*k*.28;}
 /* Far lights flicker. In the houses nearby someone turns in, someone gets home. */
 float warm=smoothstep(.02,.20,c.r-c.b)*smoothstep(.25,.5,lum);
 float far=box(v,vec4(.345,.455,.52,.515),.004),near=box(v,vec4(.372,.575,.60,.70),.004);
 c.rgb*=1.+far*warm*min(1.,night+w.y*.25)*(n(v*vec2(330.,220.)+T*vec2(.9,.6))-.45)*1.1;
 c.rgb*=1.-near*warm*night*.72*smoothstep(.56,.70,n(v*vec2(15.,11.)+vec2(T*.045,-T*.03)));
 /* The lighthouse, brightest as the beam comes round. */
 {vec2 L=vec2(.5025,.4315),d=(v-L)*vec2(1.5,1.);float th=T*.62;float dir=cos(th),toward=max(0.,sin(th));float side=sign(dir)*d.x;float ln=.30*abs(dir)+.012;
  float wd=.0045+max(side,0.)*.085;float beam=smoothstep(0.,.006,side)*smoothstep(ln,ln*.15,side)*exp(-pow((d.y+side*.05)/wd,2.))*(.20+.16*abs(dir));
  float r=length(d);float halo=exp(-r*r/.00007)*(.6+.8*pow(toward,6.))+exp(-r/.022)*(.08+.34*pow(toward,8.));
  c.rgb+=vec3(1.,.90,.66)*(beam+halo)*night*open*(1.-c.rgb*.7);}
 /* The desk lamp breathes like a small flame. */
 {vec2 d=(v-vec2(.317,.712))*vec2(1.5,1.);float lit=1.-w.x;float fl=(n(vec2(T*1.7,1.))-.5)*.10+(n(vec2(T*5.,9.))-.5)*.035;c.rgb*=1.+fl*lit*exp(-dot(d,d)/.040)*mix(.5,1.,night);}
 /* Tea. */
 {vec2 d=v-vec2(.4635,.708);float up=clamp(-d.y/.150,0.,1.);float wv=(fb(vec2(d.y*17.+T*.42,T*.16))-.5)*.050*up;float x=(d.x-wv)/(.0045+.013*up);float s=exp(-x*x)*smoothstep(0.,.07,up)*pow(1.-up,1.5)*(.35+.9*fb(vec2(d.x*70.,d.y*26.+T*.75)));
  c.rgb=mix(c.rgb,vec3(.93,.94,.95)*mix(1.,.80,night),clamp(s*.55,0.,.6)*c.a);}
 vec2 g=gl_FragCoord.xy/px;{float jag=(n(raw*vec2(9.,13.))-.5)*.07+(n(raw*vec2(31.,37.))-.5)*.025,k=max(smoothstep(.175,.055,raw.x+jag),smoothstep(.915,.955,raw.y+jag*.6));if(k>0.){vec2 wu=raw*vec2(.95,.70)+vec2(.42,.06);vec3 wl=mix(texture(E,wu,1.+soft*2.).rgb,texture(E,wu,5.).rgb,.42)*(.95+.25*w.y+.12*w.x-.18*w.w)*mix(vec3(1.),vec3(1.10,.98,.88),smoothstep(.30,.0,distance(raw,vec2(.20,.80))));c.rgb=mix(c.rgb,wl,k);}}float pg=n(g*.42)*.5+n(g*vec2(.19,.27))*.5;c.rgb*=1.+(pg-.5)*.13*(1.-soft*.6);vec2 vg=vv-.5;c.rgb*=1.-dot(vg,vg)*.42;o=vec4(clamp(c.rgb,0.,1.),1.);}`;

/** One jellyfish mixed from three paintings: pale, blue and coral. */
export const JELLYFISH_FRAGMENT = `${NOISE}uniform sampler2D A,B,C;uniform vec3 m;uniform float lean,glow,go;
void main(){float t=T*2.1,ph=sin(t),rim=m.x*.34+m.y*.26+m.z*.27;rim/=max(.001,m.x+m.y+m.z);vec2 q=vec2((vv.x-.5)*1.5+.5,(vv.y-.18)*1.5),u=q;
 float s=max(0.,u.y-rim),in_=smoothstep(rim+.02,rim-.06,u.y);
 float sq=1.+(.055+.05*go)*ph*mix(1.,exp(-s*5.),1.-in_)*smoothstep(.04,.20,u.y);
 u.x=.5+(u.x-.5)*sq;u.y=.06+(u.y-.06)*(1.-(.045+.03*go)*ph*in_);
 float s1=max(0.,u.y-rim);
 u.x+=s1*(.085*sin(s1*11.-t*.95+u.x*3.)+.035*sin(s1*23.-t*1.6+u.x*14.))+lean*s1*s1*1.5;
 u.y+=s1*.05*sin(t*.95+u.x*5.);
 vec4 c=vec4(0.);if(m.x>.004)c+=texture(A,u)*m.x;if(m.y>.004)c+=texture(B,u)*m.y;if(m.z>.004)c+=texture(C,u)*m.z;
 vec2 e=min(u,1.-u);c*=smoothstep(0.,.03,min(e.x,e.y));vec2 ev=min(vv,1.-vv);
 vec3 hue=m.x*vec3(.70,.84,1.)+m.y*vec3(.42,.78,.95)+m.z*vec3(1.,.50,.36);
 {float l=dot(c.rgb,vec3(.3,.59,.11));vec2 g=gl_FragCoord.xy;float gr=n(g*.35)*.55+n(g*vec2(.13,.17))*.45;c.rgb=mix(vec3(l),c.rgb,.70);c.rgb=mix(c.rgb,c.a*mix(vec3(.20,.42,.58),c.rgb/max(c.a,.001),.80),m.y);c.rgb*=1.+(gr-.5)*.26;c*=.93-.16*smoothstep(.45,.75,gr);}
 c.rgb+=c.rgb*glow*(.10+.06*ph);
 float d=length(q-vec2(.5,.20)),h=(1.-smoothstep(0.,.44,d));h=h*h*h*glow*(.40+.05*ph);
 o=c+vec4(hue*h,h*.35)*(1.-c.a);o.rgb=min(o.rgb,vec3(1.));}`;
