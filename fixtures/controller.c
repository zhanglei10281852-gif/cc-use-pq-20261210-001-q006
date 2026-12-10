#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#define PROBE __attribute__((noinline, noclone))
#ifndef FIRMWARE
#define FIRMWARE 0
#endif

static volatile unsigned observations;
static int batch_mode = 0;
/*
 * Continuous batches reuse one process, so a scan latch that is not cleared
 * survives into the next item. FIRMWARE 1 models the paused-line defect: once
 * an item is marked uncertain, later items keep reading that scan state even
 * though every item is processed from its own cycle_begin probe.
 */
#if FIRMWARE == 1
static volatile int held = 0;
#else
static volatile int held __attribute__((unused)) = 0;
#endif

PROBE void cycle_begin(void) { observations += 1; }
PROBE void valid_scan(void) { observations += 2; }
PROBE void uncertain_scan(void) { observations += 3; }
PROBE void battery_lane(void) { observations += 5; }
PROBE void optical_lane(void) { observations += 7; }
PROBE void mixed_lane(void) { observations += 11; }
PROBE void review_lane(void) { observations += 13; }
PROBE void route_commit(void) { observations += 17; }
PROBE void cycle_end(void) { observations += 19; }

/*
 * Batch runs keep one process alive across items and may be killed at the
 * execution deadline. stdio buffering would lose already-decided lanes in that
 * case, so batch output is emitted through an unbuffered direct write while
 * cold single-item invocations keep their puts() contract.
 */
static void emit_lane(const char *lane) {
    if (!batch_mode) {
        puts(lane);
        return;
    }
    char line[16];
    size_t length = 0;
    while (lane[length] != '\0' && length < 14) {
        line[length] = lane[length];
        length += 1;
    }
    line[length++] = '\n';
    (void)write(1, line, length);
}

static long parse_arg(char **argv, int index) {
    return strtol(argv[index], NULL, 10);
}

static int classify(long grams, long voltage, long reflectance, long readable) {
    cycle_begin();
    if (!readable || grams < 200) {
        uncertain_scan();
        review_lane();
        emit_lane("review");
    } else {
        if (FIRMWARE == 1) {
            /*
             * A cold invocation starts with held == 0. In a continuous batch
             * the latch stays set after an uncertain item and is only cleared
             * by a completed valid scan.
             */
            if (held || reflectance == 700) {
                uncertain_scan();
                held = 1;
            } else {
                valid_scan();
                held = 0;
            }
        } else if (FIRMWARE == 2 && grams == 913) {
            return 71;
        } else {
            valid_scan();
        }
        if (voltage >= 1500) {
            battery_lane();
            emit_lane("battery");
        } else if (reflectance >= 650) {
            optical_lane();
            emit_lane("optical");
        } else {
            mixed_lane();
            emit_lane("mixed");
        }
    }
    route_commit();
    cycle_end();
    return 0;
}

static int run_single(int argc, char **argv) {
    if (argc != 5) return 64;
    const long grams = parse_arg(argv, 1);
    const long voltage = parse_arg(argv, 2);
    const long reflectance = parse_arg(argv, 3);
    const long readable = parse_arg(argv, 4);
    return classify(grams, voltage, reflectance, readable);
}

static void stall_without_trace(void) {
    for (;;) {
        /*
         * A syscall sleep keeps the process alive until the host deadline
         * without emitting guest instructions into the singlestep trace.
         */
        (void)sleep(1);
    }
}

static int run_batch(int argc, char **argv) {
    if (argc < 2) return 64;
    const long count = parse_arg(argv, 1);
    if (count < 1 || count > 48 || argc != 2 + count * 4) return 64;
    batch_mode = 1;
    for (long item = 0; item < count; item += 1) {
        const int base = 2 + (int)item * 4;
        const long grams = parse_arg(argv, base);
        const long voltage = parse_arg(argv, base + 1);
        const long reflectance = parse_arg(argv, base + 2);
        const long readable = parse_arg(argv, base + 3);
        /*
         * FIRMWARE 2 exits after the first committed item, leaving every
         * following intake item unstarted inside the same continuous run.
         */
        if (FIRMWARE == 2 && item == 1) return 71;
        /*
         * FIRMWARE 3 stalls in the middle of the second item so the run only
         * reaches its execution deadline after the first item has closed.
         */
        if (FIRMWARE == 3 && item == 1) {
            cycle_begin();
            stall_without_trace();
        }
        const int code = classify(grams, voltage, reflectance, readable);
        if (code != 0) return code;
    }
    return 0;
}

int main(int argc, char **argv) {
    /*
     * Five arguments means one cold item; a leading count argument selects
     * the ordered continuous batch protocol used on the restarted line.
     */
    if (argc == 5) return run_single(argc, argv);
    return run_batch(argc, argv);
}
