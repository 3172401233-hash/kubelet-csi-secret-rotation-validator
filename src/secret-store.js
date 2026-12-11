import {
  ResourceLimitError,
  SensitiveParameterLeaseError,
  StaleSecretError,
  TenantMismatchError,
} from "./errors.js";

export class SecretStore {
  constructor(resourceTracker) {
    this.resourceTracker = resourceTracker;
    this.secrets = new Map();
    this.liveMaterialization = new Map();
    this.audience = new Map();
    this.violations = 0;
  }

  issue(secretRef, tenantId, sensitiveParameters) {
    if (!this.secrets.has(secretRef) && !this.resourceTracker.check("secretRefs", this.secrets.size)) {
      throw new ResourceLimitError("secretRefs", this.resourceTracker.limits.secretRefs);
    }
    this.secrets.set(secretRef, {
      secretRef,
      tenantId,
      generation: 1,
      revoked: false,
      rotatedTo: null,
      sensitiveParameters,
    });
    this.audience.set(secretRef, new Set());
    return this.secrets.get(secretRef);
  }

  rotate(oldRef, newRef, sensitiveParameters) {
    const previous = this.secrets.get(oldRef);
    if (!previous) {
      throw new StaleSecretError(oldRef);
    }
    if (!this.secrets.has(newRef) && !this.resourceTracker.check("secretRefs", this.secrets.size)) {
      throw new ResourceLimitError("secretRefs", this.resourceTracker.limits.secretRefs);
    }
    previous.revoked = true;
    previous.rotatedTo = newRef;
    this.secrets.set(newRef, {
      secretRef: newRef,
      tenantId: previous.tenantId,
      generation: previous.generation + 1,
      revoked: false,
      rotatedTo: null,
      sensitiveParameters,
    });
    this.audience.set(newRef, new Set());
    for (const podUid of this.liveMaterialization.keys()) {
      const lease = this.liveMaterialization.get(podUid);
      if (lease.secretRef === oldRef) {
        this.liveMaterialization.delete(podUid);
      }
    }
    return this.secrets.get(newRef);
  }

  materialize(secretRef, podUid, expectedTenant) {
    const secret = this.secrets.get(secretRef);
    if (!secret || secret.revoked) {
      throw new StaleSecretError(secretRef);
    }
    if (expectedTenant && secret.tenantId !== expectedTenant) {
      throw new TenantMismatchError(expectedTenant, secret.tenantId);
    }
    const audience = this.audience.get(secretRef);
    if (!audience.has(podUid)) {
      if (this.liveMaterialization.has(podUid)) {
        const existing = this.liveMaterialization.get(podUid);
        if (existing.secretRef !== secretRef) {
          this.violations += 1;
          throw new SensitiveParameterLeaseError(secretRef, existing.podUid, podUid);
        }
      }
      for (const [otherPod, lease] of this.liveMaterialization) {
        if (otherPod !== podUid && lease.secretRef === secretRef) {
          this.violations += 1;
          throw new SensitiveParameterLeaseError(secretRef, otherPod, podUid);
        }
      }
      this.liveMaterialization.set(podUid, { secretRef, podUid });
      audience.add(podUid);
    }
    return { ...secret.sensitiveParameters };
  }

  releasePod(podUid) {
    this.liveMaterialization.delete(podUid);
  }

  get(secretRef) {
    return this.secrets.get(secretRef);
  }

  crossPodUses() {
    return this.violations;
  }

  audienceOf(secretRef) {
    return [...(this.audience.get(secretRef) ?? [])];
  }
}
