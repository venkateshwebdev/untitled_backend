import { Response } from "express"

export class ApiResponse {
  static success<T>(res: Response, data: T, statusCode = 200) {
    return res.status(statusCode).json(data)
  }

  static created<T>(res: Response, data: T) {
    return res.status(201).json(data)
  }

  static paginated<T>(
    res: Response,
    data: T[],
    pagination: { page: number; pageSize: number; totalCount: number },
  ) {
    return res.status(200).json({ data, pagination })
  }

  static error(res: Response, statusCode: number, message: string) {
    return res.status(statusCode).json({ error: message })
  }
}
