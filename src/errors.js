export class CSIError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = new.target.name;
    this.code = options.code;
    this.volumeId = options.volumeId;
  }
}

export class StaleSecretError extends CSIError {
  constructor(secretRef, volumeId) {
    super(`secret ${secretRef} is revoked and cannot authorize volume ${volumeId}`, {
      code: "STALE_SECRET",
      volumeId,
    });
  }
}

export class TenantMismatchError extends CSIError {
  constructor(expectedTenant, actualTenant, volumeId) {
    super(
      `tenant mismatch on volume ${volumeId}: attachment requires ${expectedTenant}, request presented ${actualTenant}`,
      { code: "TENANT_MISMATCH", volumeId },
    );
  }
}

export class GenerationFencedError extends CSIError {
  constructor(nodeId, expectedGeneration, observedGeneration, volumeId) {
    super(
      `node ${nodeId} generation ${observedGeneration} is fenced by generation ${expectedGeneration} on volume ${volumeId}`,
      { code: "GENERATION_FENCED", volumeId },
    );
  }
}

export class AttachmentFencedError extends CSIError {
  constructor(volumeId) {
    super(`attachment for volume ${volumeId} is fenced and cannot accept mount operations`, {
      code: "ATTACHMENT_FENCED",
      volumeId,
    });
  }
}

export class SensitiveParameterLeaseError extends CSIError {
  constructor(secretRef, existingPod, requestingPod) {
    super(
      `sensitive parameters of secret ${secretRef} are already leased by pod ${existingPod}; pod ${requestingPod} must not receive them`,
      { code: "SENSITIVE_PARAMETER_LEASED" },
    );
  }
}

export class RollbackError extends CSIError {
  constructor(volumeId, cause) {
    super(`failed mount on volume ${volumeId} was not fully rolled back: ${cause.message}`, {
      code: "ROLLBACK_FAILED",
      volumeId,
    });
    this.cause = cause;
  }
}

export class ResourceLimitError extends CSIError {
  constructor(resource, limit) {
    super(`hard limit of ${limit} exceeded for ${resource}`, { code: "RESOURCE_LIMIT" });
    this.resource = resource;
    this.limit = limit;
  }
}

export class RecoveryCorruptionError extends CSIError {
  constructor(volumeId, detail) {
    super(`durable attachment log for volume ${volumeId} is inconsistent: ${detail}`, {
      code: "RECOVERY_CORRUPTION",
      volumeId,
    });
  }
}
