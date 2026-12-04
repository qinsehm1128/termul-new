//! Desktop Opus encoder bridge (macOS 13+): PCM -> `kAudioFormatOpus` with the
//! system `AVAudioConverter`. Compiled by `build.rs` with `clang -fobjc-arc`
//! and linked against AVFAudio. There is no vendored libopus.
//!
//! Contract (frozen wire v1): 48 kHz stereo, 960-frame (20 ms) packets, 64 kbps.
//! The encoder accepts the PCM layouts supported by AVAudioConverter (ScreenCaptureKit
//! delivers Float32; the format is read from the sample buffer) and converts it
//! to 48 kHz stereo non-interleaved Float32 internally, so a mono or 44.1 kHz
//! source still produces 960-frame Opus packets.
//!
//! Nothing here is thread-safe: one encoder belongs to one capture thread.

#import <Foundation/Foundation.h>
#import <AVFAudio/AVFAudio.h>
#import <CoreAudio/CoreAudioTypes.h>
#import <CoreMedia/CoreMedia.h>

#include <stdint.h>
#include <stdbool.h>

#define SE_OPUS_OK 0
#define SE_OPUS_INVALID -1
#define SE_OPUS_ENCODER_UNAVAILABLE -2
#define SE_OPUS_CONVERT_ERROR -3
#define SE_OPUS_OVERFLOW -4

static const double kSeOpusSampleRate = 48000.0;
static const uint32_t kSeOpusFrameSamples = 960;
static const uint32_t kSeOpusChannels = 2;
static const uint32_t kSeOpusBitRate = 64000;
static const uint32_t kSeOpusMaxPacket = 1500;
// Audio queued beyond this (1 s) is dropped: a stalled consumer must not pin
// unbounded PCM. The drop surfaces as the discontinuity flag on the next packet.
static const uint32_t kSeOpusMaxQueuedFrames = 48000;

@interface SeOpusEncoder : NSObject
@property(nonatomic, strong) AVAudioFormat *inputFormat;   // as delivered by SCK
@property(nonatomic, strong) AVAudioConverter *pcmConverter; // input -> 48k stereo f32
@property(nonatomic, strong) AVAudioConverter *opusEncoder; // 48k stereo f32 -> Opus
@property(nonatomic, strong) AVAudioFormat *pcmFormat;
@property(nonatomic, strong) AVAudioFormat *opusFormat;
@property(nonatomic, strong) NSMutableArray<AVAudioPCMBuffer *> *fifo;
@property(nonatomic, assign) uint64_t queuedFrames;
@property(nonatomic, assign) uint64_t nextPacketSampleTime;
@property(nonatomic, assign) bool pendingDiscontinuity;
@property(nonatomic, assign) uint64_t packets;
@property(nonatomic, assign) uint64_t droppedPackets;
@end

@implementation SeOpusEncoder

- (instancetype)initWithInputStreamDescription:(const AudioStreamBasicDescription *)asbd {
    self = [super init];
    if (!self) return nil;
    AVAudioFormat *input = [[AVAudioFormat alloc] initWithStreamDescription:asbd];
    if (input == nil) return nil;
    _inputFormat = input;
    _pcmFormat = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                sampleRate:kSeOpusSampleRate
                                                  channels:kSeOpusChannels
                                               interleaved:NO];
    AudioStreamBasicDescription opusDesc = {0};
    opusDesc.mSampleRate = kSeOpusSampleRate;
    opusDesc.mFormatID = kAudioFormatOpus;
    opusDesc.mFormatFlags = 0;
    opusDesc.mBytesPerPacket = 0;
    opusDesc.mFramesPerPacket = kSeOpusFrameSamples;
    opusDesc.mBytesPerFrame = 0;
    opusDesc.mChannelsPerFrame = kSeOpusChannels;
    opusDesc.mBitsPerChannel = 0;
    opusDesc.mReserved = 0;
    _opusFormat = [[AVAudioFormat alloc] initWithStreamDescription:&opusDesc];
    if (_pcmFormat == nil || _opusFormat == nil) return nil;
    if ([input isEqual:_pcmFormat]) {
        _pcmConverter = nil;
    } else {
        _pcmConverter = [[AVAudioConverter alloc] initFromFormat:input toFormat:_pcmFormat];
        if (_pcmConverter == nil) return nil;
    }
    _opusEncoder = [[AVAudioConverter alloc] initFromFormat:_pcmFormat toFormat:_opusFormat];
    if (_opusEncoder == nil) return nil;
    _opusEncoder.bitRate = kSeOpusBitRate;
    _fifo = [NSMutableArray arrayWithCapacity:8];
    _queuedFrames = 0;
    _nextPacketSampleTime = 0;
    _pendingDiscontinuity = true; // the first packet of every encoder starts a new stream
    _packets = 0;
    _droppedPackets = 0;
    return self;
}

/// Converts one PCM block (described by the input ASBD) to 48 kHz stereo and
/// appends it to the FIFO. `sampleTime` is the host-sample clock of the first
/// frame in the block (pts * sampleRate), used to label packets.
- (int)pushAudioBufferList:(const AudioBufferList *)abl
                    frames:(uint32_t)frames
                 sampleTime:(uint64_t)sampleTime {
    if (abl == NULL || frames == 0) return SE_OPUS_INVALID;
    const AudioStreamBasicDescription *sd = self.inputFormat.streamDescription;
    const bool planar = (sd->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    const uint32_t bufferCount = planar ? sd->mChannelsPerFrame : 1;
    const uint32_t channelsPerBuffer = planar ? 1 : sd->mChannelsPerFrame;
    const uint64_t byteCount = (uint64_t)frames * sd->mBytesPerFrame;
    if (abl->mNumberBuffers != bufferCount || byteCount == 0 || byteCount > UINT32_MAX) {
        return SE_OPUS_INVALID;
    }
    for (uint32_t i = 0; i < bufferCount; i++) {
        const AudioBuffer *src = &abl->mBuffers[i];
        if (src->mNumberChannels != channelsPerBuffer || src->mData == NULL || src->mDataByteSize < byteCount) {
            return SE_OPUS_INVALID;
        }
    }
    AVAudioPCMBuffer *input = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.inputFormat
                                                             frameCapacity:frames];
    if (input == nil) return SE_OPUS_CONVERT_ERROR;
    input.frameLength = frames;
    // Preserve the source layout. Only the converted PCM is guaranteed to
    // have planar Float32 channel pointers.
    const AudioBufferList *dst = input.mutableAudioBufferList;
    if (dst->mNumberBuffers != bufferCount) return SE_OPUS_CONVERT_ERROR;
    for (uint32_t i = 0; i < bufferCount; i++) {
        const AudioBuffer *dest = &dst->mBuffers[i];
        if (dest->mNumberChannels != channelsPerBuffer || dest->mData == NULL || dest->mDataByteSize < byteCount) {
            return SE_OPUS_CONVERT_ERROR;
        }
        memcpy(dest->mData, abl->mBuffers[i].mData, (size_t)byteCount);
    }
    AVAudioPCMBuffer *converted = input;
    if (self.pcmConverter != nil) {
        // Capacity with headroom for the resampler's ratio and priming.
        double convertedCapacity = (double)frames * (kSeOpusSampleRate / sd->mSampleRate) + 64;
        if (!isfinite(convertedCapacity) || convertedCapacity > UINT32_MAX) return SE_OPUS_INVALID;
        AVAudioFrameCount capacity = (AVAudioFrameCount)convertedCapacity;
        AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.pcmFormat frameCapacity:capacity];
        if (out == nil) return SE_OPUS_CONVERT_ERROR;
        __block BOOL fed = NO;
        NSError *error = nil;
        AVAudioConverterOutputStatus status = [self.pcmConverter convertToBuffer:out error:&error withInputFromBlock:^AVAudioBuffer *_Nullable(AVAudioPacketCount inNumberOfPackets, AVAudioConverterInputStatus *outStatus) {
            if (fed) { *outStatus = AVAudioConverterInputStatus_NoDataNow; return nil; }
            fed = YES;
            *outStatus = AVAudioConverterInputStatus_HaveData;
            return input;
        }];
        if (status == AVAudioConverterOutputStatus_Error) {
            return SE_OPUS_CONVERT_ERROR;
        }
        converted = out;
    }
    if (converted.frameLength == 0) return SE_OPUS_OK;
    if (self.queuedFrames == 0) {
        self.nextPacketSampleTime = sampleTime;
    }
    if (self.queuedFrames + converted.frameLength > kSeOpusMaxQueuedFrames) {
        // Drop the backlog: stale audio is worse than a gap.
        [self.fifo removeAllObjects];
        self.queuedFrames = 0;
        self.nextPacketSampleTime = sampleTime;
        self.pendingDiscontinuity = true;
        self.droppedPackets += 1;
        return SE_OPUS_OVERFLOW;
    }
    [self.fifo addObject:converted];
    self.queuedFrames += converted.frameLength;
    return SE_OPUS_OK;
}

/// Encodes the next 960-frame packet if the FIFO holds enough audio.
/// Returns SE_OPUS_OK with `outLen` > 0, SE_OPUS_OK with `outLen` == 0 when more
/// input is needed, or a negative code on failure.
- (int)nextPacket:(uint8_t *)out capacity:(uint32_t)capacity outLen:(uint32_t *)outLen
       sampleTime:(uint64_t *)sampleTime
     discontinuity:(bool *)discontinuity {
    if (out == nil || outLen == nil) return SE_OPUS_INVALID;
    *outLen = 0;
    if (self.queuedFrames < kSeOpusFrameSamples) return SE_OPUS_OK;
    AVAudioPCMBuffer *packet = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.pcmFormat frameCapacity:kSeOpusFrameSamples];
    packet.frameLength = kSeOpusFrameSamples;
    AVAudioFrameCount copied = 0;
    while (copied < kSeOpusFrameSamples && self.fifo.count > 0) {
        AVAudioPCMBuffer *head = self.fifo[0];
        AVAudioFrameCount take = MIN(kSeOpusFrameSamples - copied, head.frameLength);
        for (uint32_t ch = 0; ch < kSeOpusChannels; ch++) {
            memcpy(packet.floatChannelData[ch] + copied, head.floatChannelData[ch], take * sizeof(float));
        }
        copied += take;
        if (take == head.frameLength) {
            [self.fifo removeObjectAtIndex:0];
        } else {
            // Partial consumption of the head: shift the remainder to the front.
            for (uint32_t ch = 0; ch < kSeOpusChannels; ch++) {
                memmove(head.floatChannelData[ch], head.floatChannelData[ch] + take, (head.frameLength - take) * sizeof(float));
            }
            head.frameLength -= take;
        }
    }
    self.queuedFrames -= kSeOpusFrameSamples;
    AVAudioCompressedBuffer *compressed = [[AVAudioCompressedBuffer alloc] initWithFormat:self.opusFormat
                                                                            packetCapacity:1
                                                                        maximumPacketSize:kSeOpusMaxPacket];
    __block BOOL fed = NO;
    NSError *error = nil;
    AVAudioConverterOutputStatus status = [self.opusEncoder convertToBuffer:compressed error:&error withInputFromBlock:^AVAudioBuffer *_Nullable(AVAudioPacketCount inNumberOfPackets, AVAudioConverterInputStatus *outStatus) {
        if (fed) { *outStatus = AVAudioConverterInputStatus_NoDataNow; return nil; }
        fed = YES;
        *outStatus = AVAudioConverterInputStatus_HaveData;
        return packet;
    }];
    if (status == AVAudioConverterOutputStatus_Error) {
        self.pendingDiscontinuity = true;
        return SE_OPUS_CONVERT_ERROR;
    }
    if (compressed.packetCount == 0 || compressed.byteLength == 0) {
        // Encoder priming: no packet yet for this block; the sample clock still
        // advances because the input was consumed.
        self.nextPacketSampleTime += kSeOpusFrameSamples;
        return SE_OPUS_OK;
    }
    if (compressed.byteLength > capacity) return SE_OPUS_OVERFLOW;
    memcpy(out, compressed.data, compressed.byteLength);
    *outLen = compressed.byteLength;
    if (sampleTime != nil) *sampleTime = self.nextPacketSampleTime;
    if (discontinuity != nil) *discontinuity = self.pendingDiscontinuity;
    self.pendingDiscontinuity = false;
    self.nextPacketSampleTime += kSeOpusFrameSamples;
    self.packets += 1;
    return SE_OPUS_OK;
}

@end

#pragma mark - C interface

void *se_opus_encoder_create(const AudioStreamBasicDescription *asbd) {
    if (asbd == NULL || asbd->mFormatID != kAudioFormatLinearPCM ||
        !isfinite(asbd->mSampleRate) || asbd->mSampleRate <= 0 || asbd->mBytesPerFrame == 0 ||
        asbd->mChannelsPerFrame == 0) return NULL;
    SeOpusEncoder *encoder = [[SeOpusEncoder alloc] initWithInputStreamDescription:asbd];
    if (encoder == nil) return NULL;
    return (void *)CFBridgingRetain(encoder);
}

void se_opus_encoder_destroy(void *handle) {
    if (handle == NULL) return;
    CFRelease(handle);
}

int se_opus_encoder_push(void *handle, const AudioBufferList *abl, uint32_t frames, uint64_t sampleTime) {
    if (handle == NULL) return SE_OPUS_INVALID;
    return [(__bridge SeOpusEncoder *)handle pushAudioBufferList:abl frames:frames sampleTime:sampleTime];
}

int se_opus_encoder_next(void *handle, uint8_t *out, uint32_t capacity, uint32_t *outLen,
                         uint64_t *sampleTime, bool *discontinuity) {
    if (handle == NULL) return SE_OPUS_INVALID;
    return [(__bridge SeOpusEncoder *)handle nextPacket:out capacity:capacity outLen:outLen
                                             sampleTime:sampleTime discontinuity:discontinuity];
}

/// Probes whether the system PCM->Opus converter exists. Cached by the caller.
bool se_opus_encoder_available(void) {
    AVAudioFormat *pcm = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                          sampleRate:kSeOpusSampleRate
                                                            channels:kSeOpusChannels
                                                         interleaved:NO];
    AudioStreamBasicDescription opusDesc = {0};
    opusDesc.mSampleRate = kSeOpusSampleRate;
    opusDesc.mFormatID = kAudioFormatOpus;
    opusDesc.mFramesPerPacket = kSeOpusFrameSamples;
    opusDesc.mChannelsPerFrame = kSeOpusChannels;
    AVAudioFormat *opus = [[AVAudioFormat alloc] initWithStreamDescription:&opusDesc];
    if (pcm == nil || opus == nil) return false;
    AVAudioConverter *converter = [[AVAudioConverter alloc] initFromFormat:pcm toFormat:opus];
    return converter != nil;
}

