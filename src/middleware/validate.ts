import { ObjectId } from "mongodb"
import { ApiError } from "../utils/apiError.js"

export function validateObjectId(id: string, label = "ID"): void {
  if (!ObjectId.isValid(id)) {
    throw ApiError.badRequest(`Invalid ${label}`)
  }
}
