import dotenv from "dotenv";

dotenv.config({ path: process.env.NODE_ENV === "production" ? ".env" : ".env" });

interface EnvConfig {
  PORT: number;
  MONGODB_URI: string;
  NODE_ENV: "development" | "production" | "test";
  JWT_SECRET: string;
  INTERNAL_API_SECRET?: string;
}

function getEnv(): EnvConfig {
  const required = ["MONGODB_URI"] as const;
  const nodeEnv = (process.env.NODE_ENV as EnvConfig["NODE_ENV"]) ?? "development";

  if (nodeEnv === "production" && !process.env.INTERNAL_API_SECRET) {
    throw new Error("Missing required environment variable in production: INTERNAL_API_SECRET");
  }

  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`Missing required environment variable: ${key}`);
    }
  }

  return {
    PORT: parseInt(process.env.PORT ?? "3001", 10),
    MONGODB_URI: process.env.MONGODB_URI!,
    NODE_ENV: nodeEnv,
    JWT_SECRET: process.env.JWT_SECRET ?? "dev-secret-change-in-production",
    INTERNAL_API_SECRET: process.env.INTERNAL_API_SECRET,
  };
}

export const env = getEnv();
