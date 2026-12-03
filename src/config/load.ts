import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import type { z } from 'zod';
import {
  AnswersSchema,
  MasterResumeSchema,
  ProfileSchema,
  RulesSchema,
  TargetsSchema,
  type Answers,
  type MasterResume,
  type Profile,
  type Rules,
  type Targets,
} from './schema.ts';

export interface BotConfig {
  profileDir: string;
  profile: Profile;
  targets: Targets;
  rules: Rules;
  answers: Answers;
  master: MasterResume;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function readYaml<S extends z.ZodType>(file: string, schema: S): z.infer<S> {
  if (!existsSync(file)) {
    throw new ConfigError(`Missing config file: ${file}`);
  }
  const raw: unknown = parse(readFileSync(file, 'utf8'));
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new ConfigError(`Invalid ${file}:\n${issues}`);
  }
  return result.data;
}

/** Profiles live in <root>/profiles/<id>/. Everything except profiles/example is gitignored. */
export function loadConfig(profileId: string, root = process.cwd()): BotConfig {
  if (!/^[a-z0-9-]+$/.test(profileId)) {
    throw new ConfigError(`Invalid profile id "${profileId}"`);
  }
  const profileDir = resolve(join(root, 'profiles', profileId));
  const profile = readYaml(join(profileDir, 'profile.yaml'), ProfileSchema);
  if (profile.id !== profileId) {
    throw new ConfigError(`profile.yaml id "${profile.id}" does not match folder "${profileId}"`);
  }
  return {
    profileDir,
    profile,
    targets: readYaml(join(profileDir, 'targets.yaml'), TargetsSchema),
    rules: readYaml(join(profileDir, 'rules.yaml'), RulesSchema),
    answers: readYaml(join(profileDir, 'answers.yaml'), AnswersSchema),
    master: readYaml(join(profileDir, profile.master_resume), MasterResumeSchema),
  };
}
