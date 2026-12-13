#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <string.h>

// Go on Darwin reads executable_path from the apple vector immediately after
// envp. unsetenv compacts envp before Go starts and hides that vector. Retire
// the launcher's dyld settings in place so subprocesses don't inherit them.
__attribute__((constructor))
static void clearLauncherEnvironment(int argc, char **argv, char **envp) {
    (void)argc;
    (void)argv;
    for (char **entry = envp; *entry != NULL; ++entry) {
        if (strncmp(*entry, "DYLD_INSERT_LIBRARIES=", sizeof("DYLD_INSERT_LIBRARIES=") - 1) == 0 ||
            strcmp(*entry, "DYLD_FORCE_FLAT_NAMESPACE=1") == 0) {
            **entry = '_';
        }
    }
}

/*
 * macOS 11 (Big Sur) compatibility shim for SecTrustCopyCertificateChain,
 * which was introduced in macOS 12.0 (Monterey) and is imported by Go 1.24+
 * binaries such as the Antigravity CLI (crypto/x509/internal/macos).
 *
 * Follows Apple's Create/Copy ownership rule: returns a +1 retained CFArrayRef
 * containing the certificates from the trust evaluation, or NULL if trust is NULL.
 */
__attribute__((visibility("default")))
CFArrayRef SecTrustCopyCertificateChain(SecTrustRef trust) {
    if (trust == NULL) {
        return NULL;
    }

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    CFIndex count = SecTrustGetCertificateCount(trust);
    if (count < 0) {
        return NULL;
    }
    CFMutableArrayRef chain = CFArrayCreateMutable(
        kCFAllocatorDefault,
        count,
        &kCFTypeArrayCallBacks
    );
    if (chain == NULL) {
        return NULL;
    }
    for (CFIndex i = 0; i < count; i++) {
        SecCertificateRef cert = SecTrustGetCertificateAtIndex(trust, i);
        if (cert != NULL) {
            CFArrayAppendValue(chain, cert);
        }
    }
#pragma clang diagnostic pop

    return chain;
}
