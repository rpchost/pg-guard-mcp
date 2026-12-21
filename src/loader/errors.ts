export type LoadErrorCode =
  | "CONFIG_NOT_FOUND"
  | "CONFIG_BAD_EXTENSION"
  | "CONFIG_PERMISSIONS"
  | "CONFIG_TOO_LARGE"
  | "CONFIG_UNREADABLE"
  | "CONFIG_PARSE"
  | "CONFIG_INVALID"
  | "SECRET_MISSING"
  | "SECRET_EMPTY"
  | "SECRET_PERMISSIONS"
  | "SECRET_TOO_LARGE"
  | "SECRET_UNREADABLE";

/** Loader error with a safe code and message. It never holds secret values. */
export class ConfigLoadError extends Error {
  readonly code: LoadErrorCode;

  constructor(code: LoadErrorCode, message: string) {
    super(message);
    this.name = "ConfigLoadError";
    this.code = code;
  }
}
