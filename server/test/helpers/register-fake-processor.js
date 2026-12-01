/**
 * Registers the fake card processor (fake-processor.js) with the portal.
 *
 * Imported by a test that runs the portal's modules in its own process, and
 * loaded with `node --import` into a portal started as a process of its
 * own -- which is the only way one gets in there, since no processor is
 * built in and this file is not part of what is installed.
 */
import { registerProcessor, ProcessorError } from '../../src/services/payment-processor.js';
import { fakeProcessor } from './fake-processor.js';

registerProcessor('fake', fakeProcessor(ProcessorError));
