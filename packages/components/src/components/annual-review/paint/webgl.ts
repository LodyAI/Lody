export type Program = {
  readonly handle: WebGLProgram;
  readonly at: (uniform: string) => WebGLUniformLocation | null;
};

/** Finishes the program, or answers `null` while the device is still compiling it. */
export type PendingProgram = (wait?: boolean) => Program | null;

/**
 * Starts compiling a program drawn as one triangle that covers the whole target.
 * Asking a shader how it went makes the page wait for the graphics driver, which can
 * take long enough to be seen, so nothing is asked before the driver says it is done.
 */
export function beginProgram(
  gl: WebGL2RenderingContext,
  vertex: string,
  fragment: string
): PendingProgram {
  const parallel = gl.getExtension('KHR_parallel_shader_compile');
  const handle = gl.createProgram();
  const shaders = [
    [gl.VERTEX_SHADER, vertex] as const,
    [gl.FRAGMENT_SHADER, fragment] as const,
  ].map(([type, source]) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(handle, shader);
    return shader;
  });
  gl.bindAttribLocation(handle, 0, 'p');
  gl.linkProgram(handle);
  let program: Program | null = null;
  return (wait = false) => {
    if (program) return program;
    if (parallel && !wait && !gl.getProgramParameter(handle, parallel.COMPLETION_STATUS_KHR)) {
      return null;
    }
    if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
      const log = shaders.map((shader) => gl.getShaderInfoLog(shader)).find(Boolean);
      throw new Error(log ?? gl.getProgramInfoLog(handle) ?? 'Program failed to link');
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const locations = new Map<string, WebGLUniformLocation | null>();
    return (program = {
      handle,
      at: (uniform) => {
        if (!locations.has(uniform)) locations.set(uniform, gl.getUniformLocation(handle, uniform));
        return locations.get(uniform)!;
      },
    });
  };
}

export const createProgram = (
  gl: WebGL2RenderingContext,
  vertex: string,
  fragment: string
): Program => beginProgram(gl, vertex, fragment)(true)!;

/** Longer than this and it is better to wait for the driver than to show nothing. */
const COMPILE_PATIENCE_MS = 2000;

/** Waits for programs without holding up the page. */
export async function programsReady(pending: readonly PendingProgram[]): Promise<Program[]> {
  const from = performance.now();
  for (;;) {
    const late = performance.now() - from > COMPILE_PATIENCE_MS;
    const programs = pending.map((program) => program(late));
    if (programs.every((program) => program !== null)) return programs as Program[];
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
}

/** Browsers cap live contexts, so leaving the page has to give them back at once. */
export function releaseContext(gl: WebGL2RenderingContext | null): void {
  gl?.getExtension('WEBGL_lose_context')?.loseContext();
}
