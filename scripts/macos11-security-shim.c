#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>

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
