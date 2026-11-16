import { isDeepStrictEqual } from "node:util";
import { readReleaseToolPackage } from "./release-tool-package.mjs";
import { normalizedRecipeExecutor, effectiveRecipeExecutor } from "../../domain/release-recipe-authorization.mjs";

export async function releaseRecipeModule({ environment = process.env, expectedExecutor = null } = {}) {
  const tool = await readReleaseToolPackage(expectedExecutor != null
    ? { root: expectedExecutor.root ?? null, expectedSha256: expectedExecutor.sha256 ?? null,
      expectedLocation: expectedExecutor }
    : { root: environment.AGENT_HUB_RELEASE_TOOLS_ROOT ?? null,
      expectedSha256: environment.AGENT_HUB_RELEASE_TOOLS_SHA256 ?? null });
  if (tool.recipe?.apiVersion !== 1) throw new Error("Pinned tool has no release recipe API");
  const recipe = await tool.module(tool.recipe.module);
  if (recipe.releaseRecipeApiVersion !== 1) throw new Error("Pinned release recipe API differs");
  if (expectedExecutor && !isDeepStrictEqual(tool.location, expectedExecutor)) {
    throw new Error("Release recipe executor differs from its original authority");
  }
  return { tool, recipe };
}

export async function verifyCompatibleRecipeExecutor({ operation, generation, executor }) {
  const expected = normalizedRecipeExecutor(executor);
  const previous = effectiveRecipeExecutor(operation, generation.generation);
  if (!previous || previous.name !== expected.name || isDeepStrictEqual(previous, expected)) {
    throw new Error("Recipe update requires a different executor of the original package");
  }
  const { tool, recipe } = await releaseRecipeModule({ expectedExecutor: expected });
  if (["prepareAuthorization", "inspectMetadata", "resolveTestPlans", "createPublicationOwner", "executePublication"]
    .some(name => typeof recipe[name] !== "function") || !Array.isArray(recipe.metadataPaths)) {
    throw new Error("Replacement recipe API is incomplete");
  }
  const prepared = recipe.prepareAuthorization(structuredClone(operation.authorization));
  const { executor: originalExecutor, ...contract } = operation.authorization.recipe;
  if (!prepared || Object.keys(prepared).join() !== "recipe" || !isDeepStrictEqual(prepared.recipe, contract)) {
    throw new Error("Replacement recipe changes the original API, identity, configuration or targets");
  }
  const versions = new Set(generation.candidates.map(item => item.manifest?.publication?.releaseVersion));
  if (versions.size !== 1 || !/^\d+\.\d+\.\d+$/u.test([...versions][0] ?? "")) {
    throw new Error("Recipe update requires the exact original frozen public version");
  }
  return { executor: structuredClone(tool.location), previousExecutor: structuredClone(previous),
    generation: generation.generation + 1, releaseVersion: [...versions][0],
    validate: async () => {
      await tool.assertUnchanged();
      if (!isDeepStrictEqual(recipe.prepareAuthorization(structuredClone(operation.authorization)), prepared)) {
        throw new Error("Replacement recipe contract changed before admission");
      }
    } };
}
