import koffi from "koffi";

export type Win32Handle = bigint;
export const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;
export function isInvalidHandle(handle: Win32Handle | null): handle is null {
  return handle === null || handle === 0n || handle === INVALID_HANDLE_VALUE;
}

let savedLastError: number | undefined;

type KoffiFunction<Args extends unknown[], Result> = ((...args: Args) => Result) & {
  async: (...args: [...Args, (error: unknown, result: Result) => void]) => void;
};

function fn<Args extends unknown[], Result>(
  library: { func(definition: string): unknown },
  definition: string,
): KoffiFunction<Args, Result> {
  return library.func(definition) as KoffiFunction<Args, Result>;
}

interface SecurityAttributes {
  nLength: number;
  lpSecurityDescriptor: bigint;
  bInheritHandle: number;
}

const kernel32 = koffi.load("kernel32.dll");
const advapi32 = koffi.load("advapi32.dll");

koffi.struct("SECURITY_ATTRIBUTES", {
  nLength: "uint32_t",
  lpSecurityDescriptor: "void *",
  bInheritHandle: "int",
});
koffi.pointer("HANDLE", koffi.opaque());

const GetCurrentProcess = fn<[], Win32Handle>(kernel32, "HANDLE __stdcall GetCurrentProcess()");
const CloseHandle = fn<[Win32Handle], boolean>(kernel32, "bool __stdcall CloseHandle(HANDLE h)");
const OpenProcessToken = fn<[Win32Handle, number, [Win32Handle | null]], boolean>(
  advapi32,
  "bool __stdcall OpenProcessToken(HANDLE process, uint32_t access, _Out_ HANDLE *token)",
);
const GetTokenInformation = fn<[Win32Handle, number, Buffer | null, number, number[]], boolean>(
  advapi32,
  "bool __stdcall GetTokenInformation(HANDLE token, int infoClass, void *buf, uint32_t len, _Out_ uint32_t *retLen)",
);
const ConvertSidToStringSidW = fn<[bigint, [bigint | null]], boolean>(
  advapi32,
  "bool __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **str)",
);
const LocalFree = fn<[bigint], bigint | null>(kernel32, "void * __stdcall LocalFree(void *h)");
const ConvertStringSecurityDescriptorToSecurityDescriptorW = fn<
  [string, number, [bigint | null], number[]],
  boolean
>(
  advapi32,
  "bool __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(const char16_t *sddl, uint32_t rev, _Out_ void **sd, _Out_ uint32_t *size)",
);
const ConvertSecurityDescriptorToStringSecurityDescriptorW = fn<
  [bigint, number, number, [bigint | null], number[]],
  boolean
>(
  advapi32,
  "bool __stdcall ConvertSecurityDescriptorToStringSecurityDescriptorW(void *sd, uint32_t rev, uint32_t info, _Out_ void **str, _Out_ uint32_t *len)",
);
const GetSecurityInfo = fn<
  [Win32Handle, number, number, null, null, null, null, [bigint | null]],
  number
>(
  advapi32,
  "uint32_t __stdcall GetSecurityInfo(HANDLE handle, int objectType, uint32_t securityInfo, void *owner, void *group, void *dacl, void *sacl, _Out_ void **sd)",
);

const CreateNamedPipeW = fn<
  [string, number, number, number, number, number, number, SecurityAttributes],
  Win32Handle | null
>(
  kernel32,
  "HANDLE __stdcall CreateNamedPipeW(const char16_t *name, uint32_t openMode, uint32_t pipeMode, uint32_t maxInstances, uint32_t outBuffer, uint32_t inBuffer, uint32_t defaultTimeout, _In_ SECURITY_ATTRIBUTES *sa)",
);
const ConnectNamedPipe = fn<[Win32Handle, null], boolean>(
  kernel32,
  "bool __stdcall ConnectNamedPipe(HANDLE h, void *overlapped)",
);
const DisconnectNamedPipe = fn<[Win32Handle], boolean>(
  kernel32,
  "bool __stdcall DisconnectNamedPipe(HANDLE h)",
);
const CancelIoEx = fn<[Win32Handle, null], boolean>(
  kernel32,
  "bool __stdcall CancelIoEx(HANDLE h, void *overlapped)",
);
const PeekNamedPipe = fn<
  [Win32Handle, Buffer, number, number[], number[] | null, number[] | null],
  boolean
>(
  kernel32,
  "bool __stdcall PeekNamedPipe(HANDLE h, void *buf, uint32_t bufSize, _Out_ uint32_t *bytesAvail, _Out_ uint32_t *bytesLeft, _Out_ uint32_t *bytesLeftThisMessage)",
);
const ReadFile = fn<[Win32Handle, Buffer, number, number[], null], boolean>(
  kernel32,
  "bool __stdcall ReadFile(HANDLE h, void *buf, uint32_t n, _Out_ uint32_t *read, void *overlapped)",
);
const WriteFile = fn<[Win32Handle, Buffer, number, number[], null], boolean>(
  kernel32,
  "bool __stdcall WriteFile(HANDLE h, void *buf, uint32_t n, _Out_ uint32_t *written, void *overlapped)",
);
const FlushFileBuffers = fn<[Win32Handle], boolean>(
  kernel32,
  "bool __stdcall FlushFileBuffers(HANDLE h)",
);
const CreateFileW = fn<
  [string, number, number, SecurityAttributes | null, number, number, null],
  Win32Handle | null
>(
  kernel32,
  "HANDLE __stdcall CreateFileW(const char16_t *name, uint32_t access, uint32_t share, _In_ SECURITY_ATTRIBUTES *sa, uint32_t creation, uint32_t flags, void *template)",
);
const MoveFileExW = fn<[string, string, number], boolean>(
  kernel32,
  "bool __stdcall MoveFileExW(const char16_t *existing, const char16_t *newName, uint32_t flags)",
);
const DeleteFileW = fn<[string], boolean>(
  kernel32,
  "bool __stdcall DeleteFileW(const char16_t *name)",
);
const GetLastError = fn<[], number>(kernel32, "uint32_t __stdcall GetLastError()");
const GetNamedPipeInfo = fn<
  [Win32Handle, number[] | null, number[] | null, number[] | null, number[] | null],
  boolean
>(
  kernel32,
  "bool __stdcall GetNamedPipeInfo(HANDLE h, _Out_ uint32_t *flags, _Out_ uint32_t *outBuf, _Out_ uint32_t *inBuf, _Out_ uint32_t *maxInstances)",
);

export const PIPE_ACCESS_DUPLEX = 0x00000003;
export const FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000;
export const PIPE_TYPE_BYTE = 0x00000000;
export const PIPE_READMODE_BYTE = 0x00000000;
export const PIPE_WAIT = 0x00000000;
export const PIPE_REJECT_REMOTE_CLIENTS = 0x00000008;
export const ERROR_ACCESS_DENIED = 5;
export const ERROR_PIPE_BUSY = 231;
export const ERROR_PIPE_CONNECTED = 535;
export const ERROR_BROKEN_PIPE = 109;
export const ERROR_PIPE_NOT_CONNECTED = 233;
export const ERROR_NO_DATA = 232;
export const ERROR_OPERATION_ABORTED = 995;
export const ERROR_IO_PENDING = 997;

export const GENERIC_WRITE = 0x40000000;
export const GENERIC_READ = 0x80000000;
export const READ_CONTROL = 0x00020000;
export const FILE_SHARE_READ = 0x00000001;
export const FILE_SHARE_WRITE = 0x00000002;
export const FILE_SHARE_DELETE = 0x00000004;
export const CREATE_NEW = 1;
export const OPEN_EXISTING = 3;
export const FILE_ATTRIBUTE_NORMAL = 0x80;
export const MOVEFILE_REPLACE_EXISTING = 0x1;
export const MOVEFILE_WRITE_THROUGH = 0x8;

let cachedUserSid: string | undefined;

export function getCurrentUserSid(): string {
  if (process.platform !== "win32") {
    throw new Error("Win32 security APIs are only available on Windows");
  }
  if (cachedUserSid) return cachedUserSid;
  const tokenOut: [Win32Handle | null] = [null];
  if (!OpenProcessToken(GetCurrentProcess(), 0x0008, tokenOut)) {
    throw new Error(`OpenProcessToken failed (${GetLastError()})`);
  }
  const token = tokenOut[0];
  if (token === null) throw new Error("OpenProcessToken returned null");
  try {
    const needed = [0];
    GetTokenInformation(token, 1, null, 0, needed);
    const buffer = Buffer.alloc(needed[0] ?? 0);
    const retLen = [0];
    if (!GetTokenInformation(token, 1, buffer, buffer.length, retLen)) {
      throw new Error(`GetTokenInformation failed (${GetLastError()})`);
    }
    const sidPointer: unknown = koffi.decode(buffer, "void *") as unknown;
    if (typeof sidPointer !== "bigint") throw new Error("GetTokenInformation returned no SID");
    const sidStringOut: [bigint | null] = [null];
    if (!ConvertSidToStringSidW(sidPointer, sidStringOut) || sidStringOut[0] === null) {
      throw new Error(`ConvertSidToStringSidW failed (${GetLastError()})`);
    }
    try {
      const sid = koffi.decode.string16(sidStringOut[0]);
      if (!sid.startsWith("S-")) throw new Error("unexpected SID format");
      cachedUserSid = sid;
      return sid;
    } finally {
      LocalFree(sidStringOut[0]);
    }
  } finally {
    CloseHandle(token);
  }
}

export function buildProtectedSddl(userSid: string): string {
  return `O:${userSid}G:${userSid}D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;${userSid})`;
}

export function currentUserProtectedSddl(): string {
  return buildProtectedSddl(getCurrentUserSid());
}

export function createSecurityDescriptor(sddl: string): bigint {
  const descriptorOut: [bigint | null] = [null];
  const sizeOut = [0];
  if (
    !ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, descriptorOut, sizeOut) ||
    descriptorOut[0] === null
  ) {
    throw new Error(
      `ConvertStringSecurityDescriptorToSecurityDescriptorW failed (${GetLastError()})`,
    );
  }
  return descriptorOut[0];
}

export function freeSecurityDescriptor(descriptor: bigint): void {
  LocalFree(descriptor);
}

export function makeSecurityAttributes(descriptor: bigint): SecurityAttributes {
  return {
    nLength: koffi.sizeof("SECURITY_ATTRIBUTES"),
    lpSecurityDescriptor: descriptor,
    bInheritHandle: 0,
  };
}

export function createNamedPipeHandle(options: {
  pipeName: string;
  sddl: string;
  firstInstance: boolean;
  maxInstances?: number;
  outBufferSize?: number;
  inBufferSize?: number;
}): Win32Handle | null {
  const descriptor = createSecurityDescriptor(options.sddl);
  try {
    const attributes = makeSecurityAttributes(descriptor);
    const openMode =
      PIPE_ACCESS_DUPLEX | (options.firstInstance ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0);
    const pipeMode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    const handle = CreateNamedPipeW(
      options.pipeName,
      openMode,
      pipeMode,
      options.maxInstances ?? 64,
      options.outBufferSize ?? 65536,
      options.inBufferSize ?? 65536,
      0,
      attributes,
    );
    if (isInvalidHandle(handle)) {
      savedLastError = GetLastError();
      return null;
    }
    return handle;
  } finally {
    freeSecurityDescriptor(descriptor);
  }
}

export function lastError(): number {
  if (savedLastError !== undefined) {
    const value = savedLastError;
    savedLastError = undefined;
    return value;
  }
  return GetLastError();
}

export function pipeConnectAsync(
  handle: Win32Handle,
  callback: (error: unknown, connected: boolean) => void,
): void {
  ConnectNamedPipe.async(handle, null, callback);
}

export function pipeReadAsync(
  handle: Win32Handle,
  buffer: Buffer,
  readLength: number[],
  callback: (error: unknown, ok: boolean) => void,
): void {
  ReadFile.async(handle, buffer, buffer.length, readLength, null, callback);
}

export function pipeWriteAsync(
  handle: Win32Handle,
  buffer: Buffer,
  written: number[],
  callback: (error: unknown, ok: boolean) => void,
): void {
  WriteFile.async(handle, buffer, buffer.length, written, null, callback);
}

export function pipeConnectSync(handle: Win32Handle): boolean {
  return ConnectNamedPipe(handle, null);
}

export function pipePeekConnected(handle: Win32Handle): boolean {
  const bytesAvailable = [0];
  const bytesLeft = [0];
  const bytesLeftThisMessage = [0];
  return PeekNamedPipe(handle, Buffer.alloc(1), 1, bytesAvailable, bytesLeft, bytesLeftThisMessage);
}

export function pipeCancelIo(handle: Win32Handle): boolean {
  return CancelIoEx(handle, null);
}

export function pipeDisconnect(handle: Win32Handle): boolean {
  return DisconnectNamedPipe(handle);
}

export function closeHandle(handle: Win32Handle): boolean {
  return CloseHandle(handle);
}

export function pipeInfoFlags(handle: Win32Handle): number | undefined {
  const flags = [0];
  if (!GetNamedPipeInfo(handle, flags, null, null, null)) return undefined;
  return flags[0];
}

export function writeFileSync(handle: Win32Handle, data: Buffer): number {
  const written = [0];
  if (!WriteFile(handle, data, data.length, written, null)) {
    throw new Error(`WriteFile failed (${GetLastError()})`);
  }
  return written[0] ?? 0;
}

export function createFileW(options: {
  filePath: string;
  access: number;
  sddl?: string;
  creationDisposition: number;
}): Win32Handle | null {
  let descriptor: bigint | null = null;
  let attributes: SecurityAttributes | null = null;
  try {
    if (options.sddl) {
      descriptor = createSecurityDescriptor(options.sddl);
      attributes = makeSecurityAttributes(descriptor);
    }
    const handle = CreateFileW(
      options.filePath,
      options.access,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      attributes,
      options.creationDisposition,
      FILE_ATTRIBUTE_NORMAL,
      null,
    );
    if (isInvalidHandle(handle)) {
      savedLastError = GetLastError();
      return null;
    }
    return handle;
  } finally {
    if (descriptor !== null) freeSecurityDescriptor(descriptor);
  }
}

export function flushFileBuffers(handle: Win32Handle): boolean {
  return FlushFileBuffers(handle);
}

export function moveFileEx(existingPath: string, newPath: string, flags: number): boolean {
  return MoveFileExW(existingPath, newPath, flags);
}

export function deleteFileW(filePath: string): boolean {
  return DeleteFileW(filePath);
}

export function queryHandleSecuritySddl(handle: Win32Handle, objectType = 1): string {
  const securityInfo = 0x1 | 0x2 | 0x4; // OWNER | GROUP | DACL
  const descriptorOut: [bigint | null] = [null];
  const result = GetSecurityInfo(
    handle,
    objectType,
    securityInfo,
    null,
    null,
    null,
    null,
    descriptorOut,
  );
  if (result !== 0 || descriptorOut[0] === null) {
    throw new Error(`GetSecurityInfo failed (${result})`);
  }
  try {
    const stringOut: [bigint | null] = [null];
    const lengthOut = [0];
    if (
      !ConvertSecurityDescriptorToStringSecurityDescriptorW(
        descriptorOut[0],
        1,
        securityInfo,
        stringOut,
        lengthOut,
      ) ||
      stringOut[0] === null
    ) {
      throw new Error(
        `ConvertSecurityDescriptorToStringSecurityDescriptorW failed (${GetLastError()})`,
      );
    }
    try {
      return koffi.decode.string16(stringOut[0]);
    } finally {
      LocalFree(stringOut[0]);
    }
  } finally {
    LocalFree(descriptorOut[0]);
  }
}

export function queryFileSecuritySddl(filePath: string): string {
  const handle = createFileW({
    filePath,
    access: READ_CONTROL,
    creationDisposition: OPEN_EXISTING,
  });
  if (handle === null) throw new Error(`CreateFileW failed (${GetLastError()})`);
  try {
    return queryHandleSecuritySddl(handle);
  } finally {
    CloseHandle(handle);
  }
}

export function queryNamedPipeSecuritySddl(pipeName: string): string {
  const handle = createFileW({
    filePath: pipeName,
    access: GENERIC_READ | GENERIC_WRITE | READ_CONTROL,
    creationDisposition: OPEN_EXISTING,
  });
  if (handle === null) throw new Error(`CreateFileW(pipe) failed (${GetLastError()})`);
  try {
    return queryHandleSecuritySddl(handle, 6);
  } finally {
    CloseHandle(handle);
  }
}

export function isWindows(): boolean {
  return process.platform === "win32";
}
