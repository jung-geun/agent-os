export class AppError extends Error {
  constructor(public code: string, message: string, public status = 422, public retryable = false, public details?: unknown) { super(message); this.name = 'AppError'; }
}
