export type MemoryStorageEntry = {
  path: string;
  kind: 'file' | 'directory';
  sizeBytes: number;
  revision?: number;
  updatedAt?: number;
  tags?: string[];
  description?: string;
};

export type MemoryStorageStat = {
  path: string;
  kind: 'file' | 'directory';
  sizeBytes: number;
  revision: number;
  updatedAt: number;
  sha256?: string;
  tags?: string[];
  description?: string;
};

export type MemoryStorageReadResult = {
  path: string;
  content: string;
  sizeBytes: number;
  revision: number;
  updatedAt: number;
  sha256?: string;
  tags?: string[];
  description?: string;
};

export type MemoryStorageWriteMode = 'replace' | 'create' | 'append';

export type MemoryStorageWriteOptions = {
  mode?: MemoryStorageWriteMode;
  /** Omitted or `-1` performs an unconditional write, `0` requires creation, and a positive integer performs a CAS update. */
  expectedRevision?: number;
  tags?: readonly string[];
  description?: string;
};

export type MemoryStorageWriteResult = {
  path: string;
  sizeBytes: number;
  revision: number;
  updatedAt: number;
  changed: boolean;
};

export type MemoryStorageMoveOptions = {
  overwrite?: boolean;
  expectedRevision?: number;
};

export type MemoryStorageDeleteOptions = {
  expectedRevision?: number;
};

export type MemoryStorageSearchOptions = {
  query: string;
  prefix?: string;
  limit?: number;
};

export type MemoryStorageSearchHit = {
  path: string;
  line?: number;
  snippet: string;
  score?: number;
  metadata?: Record<string, string>;
  links?: string[];
  memoryId?: string;
};

export type MemoryStorageFindOptions = {
  prefix?: string;
  name?: string;
  tag?: string;
};

export type MemoryStorageStatus = {
  available: boolean;
  provisioned: boolean;
  reason?: string;
};

export type MemoryStorageErrorCode =
  | 'not_found'
  | 'conflict'
  | 'invalid_path'
  | 'already_exists'
  | 'access_denied'
  | 'unavailable'
  | 'payload_too_large';

export type MemoryStorageTransactionOp =
  | {
      op: 'write';
      path: string;
      content: string;
      options?: MemoryStorageWriteOptions;
    }
  | {
      op: 'move';
      fromPath: string;
      toPath: string;
      options?: MemoryStorageMoveOptions;
    }
  | {
      op: 'delete';
      path: string;
      options?: MemoryStorageDeleteOptions;
    };
