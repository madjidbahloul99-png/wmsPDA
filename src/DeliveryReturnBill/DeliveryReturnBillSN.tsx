import React, {
  useState,
  useRef,
  useEffect,
  useCallback,
  useMemo,
} from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  TouchableOpacity,
  FlatList,
  ScrollView,
  StatusBar,
  ActivityIndicator,
  Image,
  Dimensions,
  DeviceEventEmitter,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useGlobalStr } from '../../GlobalStrContext';
import { ApiContext, checkSNTraceability, getScannedSNs } from './api';
import { ReturnContext, ScannedSNRecord } from './types';
import { EVENT_RETURNED } from './events';

/**
 * Page 2 - Scan the SN of the returned product and check its delivery traceability.
 *
 * The server answers a status (ValidateProductSN):
 *
 *   A - the SN model is the selected model          -> the confirm page
 *   B - the SN model is in the bill, not selected   -> inline message, stay
 *   C - the SN model is not in this return bill     -> inline message, stay
 *   D - the SN is not in the delivery traceability  -> the EAN page
 *   E - the SN was already returned in this bill    -> inline message, stay
 *   S - the SN is already in stock                  -> inline message, stay
 *
 * The saved SN list comes from GetScannedSNs and is refreshed when this screen
 * opens, regains focus, or a return is saved.
 */
export default function DeliveryReturnBillSN({ navigation, route }: any) {
  const params: ReturnContext = useMemo(
    () => route.params || {},
    [route.params],
  );

  const {
    gs_deliveryReturnAPI,
    gs_wareCode,
    gs_userCode,
    gs_userName,
    gs_PasswordSalt,
    gs_version,
    gs_classCode,
    gs_IPAddress,
  } = useGlobalStr();

  const apiCtx: ApiContext = useMemo(
    () => ({
      gs_deliveryReturnAPI,
      gs_wareCode,
      gs_userCode,
      gs_userName,
      gs_PasswordSalt,
      gs_version,
      gs_classCode,
      gs_IPAddress,
    }),
    [
      gs_deliveryReturnAPI,
      gs_wareCode,
      gs_userCode,
      gs_userName,
      gs_PasswordSalt,
      gs_version,
      gs_classCode,
      gs_IPAddress,
    ],
  );

  // Screen states
  const [txtSN, setTxtSN] = useState('');
  const [labelError, setLabelError] = useState('');
  const [labelStatus, setLabelStatus] = useState('');
  const [doneQty, setDoneQty] = useState<number>(params.f_doneQty || 0);
  const [planQty, setPlanQty] = useState<number>(params.f_planQty || 0);
  const [products, setProducts] = useState<ScannedSNRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [showKeyboard] = useState(false);

  const txtSNRef = useRef<TextInput>(null);
  const scanTimer = useRef<any>(null);
  // Bumped to remount the input: a fresh native view focuses itself through
  // autoFocus, the only reliable way on Android after a screen pop.
  const [inputKey, setInputKey] = useState(0);
  const lastRefocusRef = useRef(0);
  const firstRenderRef = useRef(true);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True while a request is in flight, a ref is always up to date (no stale closure)
  const busyRef = useRef(false);
  const doneQtyRef = useRef(params.f_doneQty || 0);
  const planQtyRef = useRef(params.f_planQty || 0);
  // The scanned items, kept in a ref to always be up to date
  const productsRef = useRef<ScannedSNRecord[]>([]);

  // Keep the quantities of the selected model
  useEffect(() => {
    const nextPlanQty = params.f_planQty || 0;
    const nextDoneQty = params.f_doneQty || 0;
    planQtyRef.current = nextPlanQty;
    doneQtyRef.current = nextDoneQty;
    setPlanQty(nextPlanQty);
    setDoneQty(nextDoneQty);
  }, [params.f_planQty, params.f_doneQty]);
  /**
   * Remounts the SN input so its native autoFocus runs again. focus() is not
   * reliable here: React Native keeps a JS "currently focused input" pointer
   * that stays set when the native focus is lost, which makes every later
   * focus() a no-op. A new native view focuses itself on attach instead.
   */

  // Fetch already-scanned SNs whenever this screen becomes focused (including
  // its initial mount). This avoids sending the same GET twice on first open.
  const isMountedRef = useRef(true);

  useEffect(
    () => () => {
      isMountedRef.current = false;
    },
    [],
  );

  const refreshScannedSNs = useCallback(async () => {
    try {
      const rows = await getScannedSNs(apiCtx, {
        // The endpoint filters dbo.systemDeliveryCode, which it returns as
        // sapMainBillCode. f_systemDeliveryCode is instead the delivery/out bill.
        returnBillCode: params.f_sapMainBillCode || params.f_billCode || '',
        warehouseCode: params.f_wareCode || gs_wareCode || '',
        modelCode: params.f_model || '',
      });

      console.log('[DeliveryReturnBillSN] Scanned SNs', rows);
      if (isMountedRef.current) {
        setProducts(rows);
        productsRef.current = rows;
      }
    } catch (err: any) {
      console.warn('[DeliveryReturnBillSN] load scanned SNs failed', err);
      // Keep the last list on a transient network failure. A failed refresh
      // must not make a successfully saved SN disappear from the screen.
    }
  }, [
    apiCtx,
    params.f_billCode,
    params.f_sapMainBillCode,
    params.f_wareCode,
    params.f_model,
    gs_wareCode,
  ]);

  // Refresh the scanned list when the screen regains focus (e.g. after a return
  // was saved on the confirm / EAN page) so it reflects the latest server state.
  useFocusEffect(
    useCallback(() => {
      refreshScannedSNs();
      return () => {};
    }, [refreshScannedSNs]),
  );
  const refocusSN = useCallback(
    (force = false) => {
      // Never steal the focus from a screen that is already on top
      if (!navigation.isFocused()) return;
      // A completed model disables the input, it cannot take the focus
      if (!(planQtyRef.current > doneQtyRef.current)) return;
      // Ignore repeated triggers (blur + transition) of the same return
      if (!force && Date.now() - lastRefocusRef.current < 300) return;
      lastRefocusRef.current = Date.now();
      setInputKey(key => key + 1);
    },
    [navigation],
  );

  const handleSNFocus = () => {
    if (blurTimerRef.current) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    console.info('[DeliveryReturnBill] SN input focused');
  };

  const handleSNBlur = () => {
    console.info('[DeliveryReturnBill] SN input blurred');
    // A blur caused by the confirm page navigating in must not be undone
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    blurTimerRef.current = setTimeout(() => {
      blurTimerRef.current = null;
      refocusSN();
    }, 100);
  };

  /**
   * Scans back to this page: refresh the quantities and the server-side list.
   */
  useEffect(() => {
    const returnedSub = DeviceEventEmitter.addListener(
      EVENT_RETURNED,
      (data?: {
        actualQty?: number;
        planQty?: number;
        productStatus?: string;
        sn?: string;
        model?: string;
        outBillCode?: string;
        sapMainBillCode?: string;
        billFinished?: boolean;
        alreadySaved?: boolean;
      }) => {
        if (data) {
          if (data.billFinished) {
            setLabelStatus('This return bill is finished.');
          } else if (data.alreadySaved) {
            setLabelStatus('This product was already saved.');
          } else if (data.productStatus) {
            setLabelStatus(`Status: ${data.productStatus}`);
          }
          if (
            data.sn &&
            !productsRef.current.some(product => product.sn === data.sn)
          ) {
            const product: ScannedSNRecord = {
              sn: data.sn,
              model: data.model || params.f_model || '',
              outBillCode: data.outBillCode || '',
              sapMainBillCode:
                data.sapMainBillCode ||
                params.f_sapMainBillCode ||
                params.f_billCode ||
                '',
              source: '',
            };
            const list = [...productsRef.current, product];
            productsRef.current = list;
            setProducts(list);
            // The answer of the server is authoritative, another PDA may have
            // saved units of this model since the bill was scanned
            doneQtyRef.current =
              typeof data.actualQty === 'number'
                ? data.actualQty
                : doneQtyRef.current + 1;
            setDoneQty(doneQtyRef.current);
          } else if (data.sn && data.alreadySaved) {
            // The SN was already saved (possibly by another device): make sure
            // it shows up in the scanned list so the operator sees it.
            if (
              !productsRef.current.some(product => product.sn === data.sn)
            ) {
              const product: ScannedSNRecord = {
                sn: data.sn,
                model: data.model || params.f_model || '',
                outBillCode: data.outBillCode || '',
                sapMainBillCode:
                  data.sapMainBillCode ||
                  params.f_sapMainBillCode ||
                  params.f_billCode ||
                  '',
                source: '',
              };
              const list = [...productsRef.current, product];
              productsRef.current = list;
              setProducts(list);
            }
            doneQtyRef.current =
              typeof data.actualQty === 'number'
                ? data.actualQty
                : doneQtyRef.current;
            setDoneQty(doneQtyRef.current);
          } else if (typeof data.actualQty === 'number') {
            doneQtyRef.current = data.actualQty;
            setDoneQty(doneQtyRef.current);
          }

          // Re-fetch the scanned SNs from the server so the local list is
          // always in sync (another PDA may have saved returns in the meantime).
          refreshScannedSNs();
        }
        setTxtSN('');
        setLabelError('');
      },
    );

    return () => {
      returnedSub.remove();
      if (scanTimer.current) {
        clearTimeout(scanTimer.current);
      }
    };
  }, [
    params.f_billCode,
    params.f_model,
    params.f_sapMainBillCode,
    refreshScannedSNs,
  ]);

  // The screen comes back from the confirm / EAN page (saved or not): remount
  // the input once the pop animation has finished. The SN route receives
  // transitionEnd when it is revealed again (closing: false), the timer is the
  // fallback for a screen change without a native transition.
  useFocusEffect(
    useCallback(() => {
      let done = false;
      const bump = () => {
        if (done) return;
        done = true;
        refocusSN();
      };

      const sub = navigation.addListener('transitionEnd', (event: any) => {
        if (!event.closing) {
          bump();
        }
      });
      const timer = setTimeout(bump, 500);

      return () => {
        sub();
        clearTimeout(timer);
        if (blurTimerRef.current) {
          clearTimeout(blurTimerRef.current);
          blurTimerRef.current = null;
        }
      };
    }, [navigation, refocusSN]),
  );

  // Every request ends with setLoading(false): the input was disabled while
  // loading, so remount it to get the focus back, even when the request failed.
  // The delay lets a navigation to the confirm page apply first.
  useEffect(() => {
    if (firstRenderRef.current) {
      firstRenderRef.current = false;
      return;
    }
    if (loading) {
      return;
    }
    const timer = setTimeout(() => refocusSN(true), 80);
    return () => clearTimeout(timer);
  }, [loading, refocusSN]);

  const buildContext = useCallback(
    (): ReturnContext => ({
      ...params,
      f_planQty: planQty,
      f_doneQty: doneQty,
      f_diffQty: planQty - doneQty,
    }),
    [params, planQty, doneQty],
  );

  /**
   * Scanned SN handling, checks the delivery traceability.
   */
  const processSNInput = async (scannedText: string) => {
    // A scan during a request is ignored, it would navigate twice
    if (busyRef.current) return;

    if (scanTimer.current) {
      clearTimeout(scanTimer.current);
    }

    const SN = (scannedText || '')
      .replace(/[\r\n]/g, '')
      .trim()
      .toUpperCase();
    if (!SN) return;

    setTxtSN('');
    setLabelError('');
    setLabelStatus('');

    if (planQtyRef.current <= doneQtyRef.current) {
      setLabelStatus('This model is completed. SN scanning is disabled.');
      return;
    }

    // The EAN is scanned on its own page, refuse it here
    if (SN.substring(0, 3) === '613') {
      setLabelError(
        'Please scan the product SN, this is an EAN (starts with 613)!',
      );
      refocusSN(true);
      return;
    }

    setLoading(true);
    busyRef.current = true;
    try {
      // The product is already in the list of the scanned items
      const scanned = productsRef.current.some(
        product => product.sn.toUpperCase() === SN,
      );
      if (scanned) {
        setLabelError('This product was already scanned.');
        return;
      }

      const result = await checkSNTraceability(apiCtx, {
        sn: SN,
        modelCode: params.f_model || '',
        returnBillCode: params.f_billCode || '',
        warehouseCode: params.f_wareCode || gs_wareCode || '',
      });
      console.info('[DeliveryReturnBill] ValidateProductSN result', result);
      // A - the SN is the selected model: straight to the confirmation
      if (result.result === 'A' || (!result.result && result.found)) {
        // Strict plan row: without the one the server resolved for this SN
        // the save would book the unit on an arbitrary row of the model
        if (!result.planId) {
          setLabelError(
            'No open plan row for this model on the server, the return cannot be saved.',
          );
          return;
        }
        navigation.navigate('DeliveryReturnBillConfirm', {
          ...buildContext(),
          f_sn: SN,
          f_planId: result.planId,
          f_traces: result.traces,
        });
        return;
      }

      // D - the SN is in no model of the delivery traceability: scan the EAN
      if (result.result === 'D' || (!result.result && result.requiresEan)) {
        navigation.navigate('DeliveryReturnBillEAN', {
          ...buildContext(),
          f_sn: SN,
          f_requiresEan: true,
          f_initialMessage:
            result.message || `SN ${SN} not found, please scan the EAN.`,
        });
        return;
      }

      // B / C - the SN belongs to another model (in the bill or outside it):
      // stay on this page and show the message of the server
      setLabelError(
        result.message || `SN ${SN} cannot be returned on this row.`,
      );
    } catch (err: any) {
      // Network / server error: stay here, never jump to the EAN page
      setLabelError(err.message || 'Network error');
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  };

  const handleTextChange = (text: string) => {
    if (planQtyRef.current <= doneQtyRef.current) return;
    setTxtSN(text);
    setLabelError('');
    setLabelStatus('');

    if (scanTimer.current) {
      clearTimeout(scanTimer.current);
    }

    if (text.includes('\n') || text.includes('\r')) {
      const clean = text.replace(/[\r\n]/g, '').trim();
      if (clean.length > 0) {
        processSNInput(clean);
      }
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) return;

    // Auto trigger once the scanner is done
    scanTimer.current = setTimeout(() => {
      if (trimmed.length > 0) {
        processSNInput(trimmed);
      }
    }, 600);
  };

  const handleBack = () => {
    navigation.goBack();
  };

  /**
   * One item of the scanned list, everything was returned successfully so the
   * rows are all in the ink color.
   */
  const renderProduct = ({
    item,
    index,
  }: {
    item: ScannedSNRecord;
    index: number;
  }) => {
    return (
      <View
        style={[
          styles.tableRow,
          { backgroundColor: index % 2 === 0 ? '#FFFFFF' : '#F8FAFC' },
        ]}
      >
        <Text style={[styles.cell, { width: 150 }]}>{item.sn}</Text>
        <Text style={[styles.cell, { width: 130 }]}>{item.model || '-'}</Text>
        <Text style={[styles.cell, { width: 130 }]}>
          {item.outBillCode || '-'}
        </Text>
        <Text style={[styles.cell, { width: 130 }]}>
          {item.sapMainBillCode || '-'}
        </Text>
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="dark-content" backgroundColor="#F8FAFC" />

      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <TouchableOpacity onPress={handleBack} activeOpacity={0.7}>
            <Image
              source={require('../../assets/logo/left.png')}
              style={styles.returnLogo}
              resizeMode="contain"
            />
          </TouchableOpacity>
          <Text style={styles.headerTitle}>
            Delivery Return SN {gs_wareCode || ''}
          </Text>
        </View>
        <View style={styles.headerRight}>
          <Text style={styles.userNameText}>{gs_userName || gs_userCode}</Text>
        </View>
      </View>

      <View style={styles.content}>
        {/* Information of the selected model */}
        <View style={styles.infoCardWrapper}>
          <View style={styles.infoRowItem}>
            <Text style={styles.infoLabelWhite}>Source</Text>
            <Text style={styles.infoValueWhite}>
              {params.f_customerCode || '-'}#
              {params.f_wareCode || gs_wareCode || '-'}
            </Text>
          </View>
          <View style={styles.infoRowItem}>
            <Text style={styles.infoLabelWhite}>Qty</Text>
            <Text style={styles.infoValueWhite}>
              {doneQty}/{planQty}
            </Text>
          </View>
          <View style={[styles.infoRowItem, { marginBottom: 0 }]}>
            <Text style={styles.infoLabelWhite}>Model</Text>
            <Text style={styles.infoValueWhite}>{params.f_model || '-'}</Text>
          </View>
        </View>

        {labelStatus ? (
          <Text style={styles.statusText}>{labelStatus}</Text>
        ) : null}

        {/* SN input */}
        <View style={styles.inputGroup}>
          <TextInput
            key={inputKey}
            ref={txtSNRef}
            style={styles.input}
            value={txtSN}
            onChangeText={handleTextChange}
            editable={!loading && planQty > doneQty}
            placeholder=" SCAN PRODUCT SN"
            placeholderTextColor="#64748B"
            autoCapitalize="characters"
            autoCorrect={false}
            autoFocus
            showSoftInputOnFocus={showKeyboard}
            blurOnSubmit={false}
            onFocus={handleSNFocus}
            onBlur={handleSNBlur}
            selectTextOnFocus={true}
          />
          {labelError ? (
            <Text style={styles.infoText}>{labelError}</Text>
          ) : null}
        </View>

        {planQty <= doneQty ? (
          <Text style={styles.statusText}>
            This model is completed. SN scanning is disabled.
          </Text>
        ) : null}

        {/* Products that were already scanned in this session */}
        <View style={styles.tableCard}>
          <ScrollView horizontal showsHorizontalScrollIndicator={true}>
            <View>
              <View style={styles.tableHeader}>
                <Text style={[styles.headerCell, { width: 150 }]}>SN</Text>
                <Text style={[styles.headerCell, { width: 130 }]}>Model</Text>
                <Text style={[styles.headerCell, { width: 130 }]}>
                  Out Bill
                </Text>
                <Text style={[styles.headerCell, { width: 130 }]}>
                  SAP Bill
                </Text>
              </View>

              <FlatList
                data={products}
                renderItem={renderProduct}
                keyExtractor={(item, index) => `${item.sn}-${index}`}
                ListEmptyComponent={
                  <View style={styles.tableRow}>
                    <Text style={[styles.cell, { width: 540 }]}>
                      No product scanned yet
                    </Text>
                  </View>
                }
                style={{ flex: 1 }}
                initialNumToRender={10}
                maxToRenderPerBatch={10}
                windowSize={5}
                removeClippedSubviews={true}
              />
            </View>
          </ScrollView>

          <View style={styles.totalRow}>
            <Text style={styles.totalText}>{`Total: ${products.length}`}</Text>
          </View>
        </View>
      </View>

      {loading && (
        <View style={styles.loadingOverlay}>
          <ActivityIndicator size="large" color="#0052cc" />
        </View>
      )}
    </SafeAreaView>
  );
}

const { width } = Dimensions.get('window');
const scale = (size: number) => (width / 375) * size;

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8FAFC' },
  header: {
    backgroundColor: '#0052cc',
    paddingHorizontal: width * 0.05,
    height: scale(56),
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    elevation: 4,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center' },
  returnLogo: {
    width: scale(24),
    height: scale(24),
    marginRight: 10,
    tintColor: '#FFFFFF',
  },
  headerTitle: { color: '#FFFFFF', fontSize: scale(14), fontWeight: '900' },
  headerRight: { flexDirection: 'row', alignItems: 'center' },
  userNameText: { color: '#FFFFFF', fontSize: scale(12), fontWeight: '700' },
  content: { flex: 1, padding: 8 },
  infoCardWrapper: {
    backgroundColor: '#FFFFFF',
    padding: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#0052cc',
    marginBottom: 8,
  },
  infoRowItem: {
    backgroundColor: '#0052cc',
    padding: 10,
    borderRadius: 8,
    marginBottom: 6,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  infoLabelWhite: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '800',
  },
  infoValueWhite: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '900',
  },
  statusText: {
    color: '#0052cc',
    fontSize: 13,
    fontWeight: '800',
    marginBottom: 6,
    marginLeft: 4,
  },
  inputGroup: { marginBottom: 12 },
  input: {
    backgroundColor: '#e2f0eeff',
    height: 40,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 14,
    color: '#1E293B',
    fontWeight: '700',
    borderWidth: 1,
    borderColor: '#0052cc',
  },
  infoText: {
    color: '#EF4444',
    fontSize: 13,
    marginTop: 4,
    marginLeft: 4,
    fontWeight: '800',
  },
  tableCard: {
    flex: 1,
    backgroundColor: '#FFF',
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#0052cc',
    marginBottom: 8,
  },
  tableHeader: {
    flexDirection: 'row',
    backgroundColor: '#0052cc',
    paddingVertical: 10,
  },
  headerCell: {
    fontSize: 11,
    fontWeight: '800',
    color: '#FFFFFF',
    textAlign: 'center',
    textTransform: 'uppercase',
  },
  tableRow: {
    flexDirection: 'row',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    alignItems: 'center',
  },
  cell: {
    fontSize: 11,
    color: '#1E293B',
    textAlign: 'center',
    fontWeight: '600',
  },
  totalRow: {
    backgroundColor: '#F1F5F9',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    alignItems: 'flex-end',
  },
  totalText: {
    fontSize: 13,
    fontWeight: '900',
    color: '#0052cc',
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(255, 255, 255, 0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 1000,
  },
});
